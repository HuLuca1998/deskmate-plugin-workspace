/**
 * GoLand 风格 Git 分支树组件（git.html 左栏 / 窄屏「分支」标签使用）：
 * - 顶行固定「HEAD (当前分支)」，四节可折叠：本地、远程（默认分支标星）、工作树、Stash；
 * - 支持 ⌘/Ctrl 增减多选、Shift 连选、⌘A 全选与 Esc 清空（多选态不持久化）；
 * - 支持鼠标右键与键盘 ContextMenu / Shift+F10 打开右键菜单，且不改变正在查看的分支；
 * - 正在执行更新/推送的分支在行内显示旋转加载环，绝不遮挡整页。
 */
import { formatCount } from "../core/format.ts";
import {
  applySelectionClick, emptySelection, orderedSelectedIds, pruneSelection,
  selectAllIds, singleSelection, type MultiSelectState,
} from "../core/multi-select.ts";
import {
  defaultExpandedRefIds, flattenRefTree, HEAD_ROW_ID, SECTION_IDS, toggleRefNode,
  type RefTreeRow,
} from "../core/ref-tree.ts";
import { computeTreeKeyActionAt } from "../core/tree.ts";
import type { WorkspaceRef, WorkspaceStash, WorkspaceWorktree } from "../sdk/deskmate.ts";
import { renderRefTreeRow } from "./git-ref-row.ts";
import { el, icon, iconButton } from "./icons.ts";
import { focusedRowIndex } from "./list-keys.ts";
import { VirtualList } from "./virtual-list.ts";

const REF_ROW_HEIGHT = 24;

export interface RefContextMenuEvent {
  row: RefTreeRow;
  x: number;
  y: number;
  inMultiSelection: boolean;
  selectedLocalBranches: string[];
  returnFocusEl: HTMLElement | null;
}

interface RefTreeCallbacks {
  onExpandedChange: (expanded: string[]) => void;
  onScrollChange: (scrollTop: number) => void;
  onSelectHead: () => void;
  onSelectBranch: (ref: WorkspaceRef) => void;
  onSelectWorktree: (worktree: WorkspaceWorktree) => void;
  onSelectStash: (stash: WorkspaceStash) => void;
  onSelectionChange: () => void;
  onContextMenu: (ev: RefContextMenuEvent) => void;
}

export class GitRefTreeView {
  readonly rootEl = el("div", "ref-tree-root");
  readonly listEl = el("div", "ref-tree-list");

  private readonly filterInput: HTMLInputElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly countEl = el("span", "filter-badge mono");
  private readonly vlist: VirtualList<RefTreeRow>;
  private readonly callbacks: RefTreeCallbacks;

  private refs: readonly WorkspaceRef[] = [];
  private worktrees: readonly WorkspaceWorktree[] = [];
  private stashes: readonly WorkspaceStash[] = [];
  private currentBranchLabel?: string;
  private isSubdir = false;
  private refsError?: string;
  private wtError?: string;
  private stashError?: string;
  private viewingRowId: string | null = null;
  private viewingIsCurrent = true;
  private canBrowseRefs = false;
  private busyBranches: ReadonlySet<string> = new Set();

  private expanded = new Set<string>();
  private hasInitExpanded = false;
  private filterQuery = "";
  private filterTimer: ReturnType<typeof setTimeout> | null = null;
  private preFilterSnap: { expanded: Set<string>; scrollTop: number } | null = null;
  private rows: RefTreeRow[] = [];
  private allExpandableIds: string[] = [];
  private selection: MultiSelectState = emptySelection();

  constructor(callbacks: RefTreeCallbacks) {
    this.callbacks = callbacks;

    const head = el("div", "col-head ref-head");
    const filterBox = el("div", "filter-box ref-filter-box");
    filterBox.appendChild(icon("search", "ic-xs filter-ic"));
    this.filterInput = document.createElement("input");
    this.filterInput.type = "search";
    this.filterInput.className = "filter-input";
    // 树里没有标签这一节（只有分支、工作树、Stash）：占位不再写「分支或标签」，免得输标签名找不到
    this.filterInput.placeholder = "筛选分支…";
    this.filterInput.setAttribute("aria-label", "筛选分支、工作树与 Stash");
    this.countEl.hidden = true;
    this.clearBtn = iconButton("x", "清空分支筛选", () => this.clearFilter(), "filter-clear");
    this.clearBtn.hidden = true;
    filterBox.append(this.filterInput, this.countEl, this.clearBtn);
    head.appendChild(filterBox);

    this.filterInput.addEventListener("input", () => {
      const val = this.filterInput.value;
      this.clearBtn.hidden = val.length === 0;
      if (this.filterTimer !== null) clearTimeout(this.filterTimer);
      if (val.trim().length === 0) {
        this.filterTimer = null;
        this.restoreAfterFilter();
        return;
      }
      this.filterTimer = setTimeout(() => {
        this.filterTimer = null;
        if (!this.preFilterSnap) {
          this.preFilterSnap = { expanded: new Set(this.expanded), scrollTop: this.listEl.scrollTop };
        }
        this.filterQuery = this.filterInput.value;
        this.rebuild(false);
      }, 90);
    });
    this.filterInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && this.filterInput.value) {
        ev.preventDefault();
        this.clearFilter();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        this.focusRowAt(0);
      } else if (ev.key === "Enter" && this.canBrowseRefs) {
        const firstLeaf = this.rows.find((r) => r.kind === "branch" || r.kind === "worktree" || r.kind === "stash");
        if (firstLeaf) {
          ev.preventDefault();
          this.activateRow(firstLeaf);
        }
      }
    });

    this.listEl.setAttribute("role", "tree");
    this.listEl.setAttribute("aria-label", "Git 分支、工作树与 Stash 树");
    this.listEl.setAttribute("aria-multiselectable", "true");
    this.listEl.addEventListener("keydown", (ev) => this.handleKeyDown(ev));
    this.listEl.addEventListener("contextmenu", (ev) => this.handleContextMenu(ev));
    this.listEl.addEventListener("scroll", () => {
      if (!this.filterQuery) this.callbacks.onScrollChange(this.listEl.scrollTop);
    }, { passive: true });

    this.vlist = new VirtualList<RefTreeRow>({
      container: this.listEl,
      rowHeight: REF_ROW_HEIGHT,
      overscan: 6,
      renderRow: (row) => this.renderRow(row),
      keyOf: (row) => row.id,
      roving: true,
      onClick: (row, _idx, ev) => this.activateRow(row, ev),
    });

    this.rootEl.append(head, this.listEl);
  }

  get scrollTop(): number { return this.listEl.scrollTop; }
  setScrollTop(top: number): void { this.listEl.scrollTop = Math.max(0, top); }
  totalRowCount(): number { return this.rows.length; }
  mountedRowCount(): number { return this.vlist.mountedRowCount(); }
  selectionCount(): number { return this.selection.selectedIds.size; }

  /** 返回当前选中的本地分支名列表（按树展示顺序）。 */
  selectedLocalBranches(): string[] {
    const orderedIds = this.selectableRowIds();
    const picked = orderedSelectedIds(this.selection, orderedIds);
    const out: string[] = [];
    for (const id of picked) {
      if (id.startsWith("local:ref:")) out.push(id.slice("local:ref:".length));
    }
    return out;
  }

  /** 返回当前唯一选中的本地分支名（仅单选且为本地分支时非空）。 */
  singleSelectedLocalBranch(): string | null {
    if (this.selection.selectedIds.size !== 1) return null;
    const only = this.selection.selectedIds.values().next().value;
    return typeof only === "string" && only.startsWith("local:ref:") ? only.slice("local:ref:".length) : null;
  }

  clearSelection(): void {
    if (this.selection.selectedIds.size === 0) return;
    this.selection = emptySelection();
    this.rebuild(true);
    this.callbacks.onSelectionChange();
  }

  /** 供测试或键盘批量多选使用：直接设置选中的分支行 ID 集合。 */
  setSelectedRowIds(ids: readonly string[]): void {
    const valid = new Set(this.selectableRowIds());
    const next = new Set(ids.filter((id) => valid.has(id)));
    this.selection = { selectedIds: next, anchorId: ids[0] ?? null };
    this.rebuild(true);
    this.callbacks.onSelectionChange();
  }

  setSavedExpanded(ids: readonly string[] | undefined): void {
    if (ids) {
      this.expanded = new Set(ids);
      this.hasInitExpanded = true;
    } else {
      this.hasInitExpanded = false;
    }
  }

  setFilter(query: string): void {
    this.filterInput.value = query;
    this.clearBtn.hidden = query.length === 0;
    if (query.trim()) {
      if (!this.preFilterSnap) this.preFilterSnap = { expanded: new Set(this.expanded), scrollTop: this.listEl.scrollTop };
      this.filterQuery = query;
      this.rebuild(false);
    } else {
      this.restoreAfterFilter();
    }
  }

  collapseAll(): void {
    this.expanded.clear();
    this.rebuild(false);
    this.callbacks.onExpandedChange([]);
  }

  expandAll(): void {
    for (const id of this.allExpandableIds) this.expanded.add(id);
    this.rebuild(true);
    this.callbacks.onExpandedChange([...this.expanded].slice(0, 400));
  }

  /** 定位并滚入当前检出分支（GoLand 工具列「定位当前分支」按钮）。 */
  locateCurrent(): void {
    const cur = this.refs.find((r) => !r.remote && r.current);
    this.locateRowById(cur ? `local:ref:${cur.name}` : HEAD_ROW_ID);
  }

  /** 清筛选、展开祖先目录并将指定分支/引用行滚入视口与焦点。 */
  locateRowById(rowId: string): void {
    if (this.filterQuery.trim()) this.clearFilter();
    const changed = this.expandAncestorsForRowId(rowId);
    if (changed) {
      this.rebuild(true);
      this.callbacks.onExpandedChange([...this.expanded].slice(0, 400));
    }
    const idx = this.rows.findIndex((r) => r.id === rowId);
    if (idx >= 0) this.focusRowAt(idx);
  }

  toggleNodeByRow(row: RefTreeRow): void {
    if ((row.kind !== "section" && row.kind !== "folder") || this.filterQuery.trim()) return;
    toggleRefNode(this.expanded, row);
    this.rebuild(true);
    this.callbacks.onExpandedChange([...this.expanded].slice(0, 400));
  }

  revealViewing(): void {
    if (!this.viewingRowId || this.filterQuery.trim()) return;
    const changed = this.expandAncestorsForRowId(this.viewingRowId);
    if (changed) {
      this.rebuild(true);
      this.callbacks.onExpandedChange([...this.expanded].slice(0, 400));
    }
    const idx = this.rows.findIndex((r) => r.id === this.viewingRowId);
    if (idx >= 0) this.vlist.scrollToIndex(idx);
  }

  update(opts: {
    isSubdir: boolean;
    refs: readonly WorkspaceRef[];
    worktrees: readonly WorkspaceWorktree[];
    stashes: readonly WorkspaceStash[];
    currentBranchLabel?: string;
    viewingRowId?: string | null;
    viewingIsCurrent?: boolean;
    canBrowseRefs?: boolean;
    busyBranches?: ReadonlySet<string>;
    refsError?: string;
    wtError?: string;
    stashError?: string;
    preserveScroll?: boolean;
  }): void {
    this.isSubdir = opts.isSubdir;
    this.refs = opts.refs;
    this.worktrees = opts.worktrees;
    this.stashes = opts.stashes;
    this.currentBranchLabel = opts.currentBranchLabel;
    this.viewingRowId = opts.viewingRowId ?? null;
    this.viewingIsCurrent = Boolean(opts.viewingIsCurrent);
    this.canBrowseRefs = Boolean(opts.canBrowseRefs);
    this.busyBranches = opts.busyBranches ?? new Set();
    this.refsError = opts.refsError;
    this.wtError = opts.wtError;
    this.stashError = opts.stashError;
    if (!this.hasInitExpanded && opts.refs.length > 0) {
      this.expanded = defaultExpandedRefIds(opts.refs);
      this.hasInitExpanded = true;
    }
    this.rebuild(opts.preserveScroll ?? true);
  }

  dispose(): void {
    if (this.filterTimer !== null) clearTimeout(this.filterTimer);
    this.vlist.dispose();
  }

  private selectableRowIds(): string[] {
    return this.rows.filter((r) => r.kind === "branch").map((r) => r.id);
  }

  private clearFilter(): void {
    if (this.filterTimer !== null) { clearTimeout(this.filterTimer); this.filterTimer = null; }
    this.filterInput.value = "";
    this.clearBtn.hidden = true;
    this.restoreAfterFilter();
  }

  private restoreAfterFilter(): void {
    this.filterQuery = "";
    const snap = this.preFilterSnap;
    this.preFilterSnap = null;
    if (snap) this.expanded = new Set(snap.expanded);
    if (this.viewingRowId) this.expandAncestorsForRowId(this.viewingRowId);
    this.rebuild(false);
    const viewIdx = this.viewingRowId ? this.rows.findIndex((r) => r.id === this.viewingRowId) : -1;
    if (viewIdx >= 0) this.vlist.scrollToIndex(viewIdx);
    else if (snap) this.listEl.scrollTop = snap.scrollTop;
  }

  private expandAncestorsForRowId(id: string): boolean {
    let changed = false;
    const add = (k: string) => { if (!this.expanded.has(k)) { this.expanded.add(k); changed = true; } };
    if (id.startsWith("local:ref:") || id.startsWith("remote:ref:")) {
      const section = id.startsWith("remote:ref:") ? "remote" : "local";
      add(SECTION_IDS[section]);
      const parts = id.slice(section.length + 5).split("/");
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
        add(`${section}:${acc}`);
      }
    } else if (id.startsWith("wt:")) add(SECTION_IDS.worktrees);
    else if (id.startsWith("stash:")) add(SECTION_IDS.stashes);
    return changed;
  }

  private rebuild(preserveScroll: boolean): void {
    if (this.isSubdir) {
      this.rows = [{ kind: "notice", id: "subdir-note", label: "子目录项目不展示整仓分支与工作树", depth: 0 }];
      this.allExpandableIds = [];
      this.countEl.hidden = true;
      this.vlist.setItems(this.rows, false);
      return;
    }
    const flat = flattenRefTree({
      refs: this.refs,
      worktrees: this.worktrees,
      stashes: this.stashes,
      expanded: this.expanded,
      ...(this.currentBranchLabel ? { currentBranchLabel: this.currentBranchLabel } : {}),
      viewingRowId: this.viewingRowId,
      viewingIsCurrent: this.viewingIsCurrent,
      selectedRowIds: this.selection.selectedIds,
      busyBranches: this.busyBranches,
      filter: this.filterQuery,
      ...(this.refsError ? { refsError: this.refsError } : {}),
      ...(this.wtError ? { wtError: this.wtError } : {}),
      ...(this.stashError ? { stashError: this.stashError } : {}),
    });
    this.allExpandableIds = flat.allExpandableIds;
    this.rows = flat.rows.length > 0
      ? flat.rows
      : [{ kind: "notice", id: "no-match", label: flat.filtering ? "没有匹配的分支或记录" : "暂无引用数据", depth: 0 }];
    const validIds = new Set(this.selectableRowIds());
    this.selection = pruneSelection(this.selection, validIds);
    if (flat.filtering) {
      this.countEl.textContent = formatCount(flat.matchedItems, { total: flat.totalItems });
      this.countEl.hidden = false;
    } else {
      this.countEl.hidden = true;
    }
    this.vlist.setItems(this.rows, preserveScroll);
  }

  private activateRow(row: RefTreeRow, ev?: MouseEvent): void {
    if (row.kind === "head") {
      this.selection = emptySelection();
      this.callbacks.onSelectionChange();
      if (this.canBrowseRefs) this.callbacks.onSelectHead();
      return;
    }
    if (row.kind === "branch") {
      const hasMod = Boolean(ev?.metaKey || ev?.ctrlKey || ev?.shiftKey);
      if (hasMod) {
        this.selection = applySelectionClick(this.selection, this.selectableRowIds(), row.id, {
          metaKey: Boolean(ev?.metaKey), ctrlKey: Boolean(ev?.ctrlKey), shiftKey: Boolean(ev?.shiftKey),
        });
        this.rebuild(true);
        this.callbacks.onSelectionChange();
        return;
      }
      this.selection = singleSelection(row.id);
      this.rebuild(true);
      this.callbacks.onSelectionChange();
      if (this.canBrowseRefs) this.callbacks.onSelectBranch(row.ref);
      return;
    }
    if (row.kind === "worktree") {
      if (this.canBrowseRefs) this.callbacks.onSelectWorktree(row.worktree);
      return;
    }
    if (row.kind === "stash") {
      if (this.canBrowseRefs) this.callbacks.onSelectStash(row.stash);
      return;
    }
    this.toggleNodeByRow(row);
  }

  private focusRowAt(index: number): void {
    if (index < 0 || index >= this.rows.length) return;
    this.vlist.focusIndex(index);
  }

  private openMenuForRow(row: RefTreeRow, x: number, y: number, returnFocusEl: HTMLElement | null): void {
    if (row.kind === "notice") return;
    const inMulti = row.kind === "branch" && this.selection.selectedIds.size > 1 && this.selection.selectedIds.has(row.id);
    const selectedLocalBranches = inMulti
      ? this.selectedLocalBranches()
      : row.kind === "branch" && !row.ref.remote
        ? [row.ref.name]
        : [];
    this.callbacks.onContextMenu({ row, x, y, inMultiSelection: inMulti, selectedLocalBranches, returnFocusEl });
  }

  private handleContextMenu(ev: MouseEvent): void {
    const target = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-vidx]") : null;
    if (!target || !this.listEl.contains(target)) return;
    const idx = Number(target.dataset.vidx);
    const row = Number.isInteger(idx) ? this.rows[idx] : undefined;
    if (!row || row.kind === "notice") return;
    ev.preventDefault();
    this.openMenuForRow(row, ev.clientX, ev.clientY, target);
  }

  private handleKeyDown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "a") {
      ev.preventDefault();
      this.selection = selectAllIds(this.selectableRowIds());
      this.rebuild(true);
      this.callbacks.onSelectionChange();
      return;
    }
    if (ev.key === "Escape" && this.selection.selectedIds.size > 0) {
      ev.preventDefault();
      this.clearSelection();
      return;
    }
    const idx = focusedRowIndex(this.listEl);
    if (idx < 0) return;
    const curRow = this.rows[idx];
    const active = this.vlist.getMountedNode(idx);
    if (curRow && active && (ev.key === "ContextMenu" || (ev.shiftKey && ev.key === "F10"))) {
      ev.preventDefault();
      const rect = active.getBoundingClientRect();
      this.openMenuForRow(curRow, rect.left + 24, rect.bottom, active);
      return;
    }
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    // 按下标取行：不为每次按键把全部行各建一个对象
    const action = computeTreeKeyActionAt(this.rows.length, (i) => {
      const r = this.rows[i];
      if (!r) return undefined;
      const node = r.kind === "section" || r.kind === "folder";
      return { depth: r.depth, expandable: node, expanded: node ? r.expanded : false, interactive: r.kind !== "notice" };
    }, idx, ev.key, Math.max(1, Math.floor(this.listEl.clientHeight / REF_ROW_HEIGHT) - 1));
    if (!action) return;
    ev.preventDefault();
    const row = this.rows[action.index];
    if (!row || row.kind === "notice") return;
    if (action.type === "focus") this.focusRowAt(action.index);
    else this.activateRow(row);
  }

  private renderRow(row: RefTreeRow): HTMLElement {
    return renderRefTreeRow(row, {
      canBrowseRefs: this.canBrowseRefs,
      multiMode: this.selection.selectedIds.size > 1,
    });
  }
}
