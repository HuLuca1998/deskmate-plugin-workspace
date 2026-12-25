/**
 * GoLand 风格表格式提交日志列表（git.html 中栏使用）：
 * - 顶栏：文本/哈希搜索框（已加载内筛选 + 未加载完可继续翻页找）+ 「分支: xxx ×」筛选牌 + 多选计数；
 * - 有未提交改动且在当前分支时，列表首行提供「未提交的改动 (N)」快捷入口（点击在右侧看改动文件）；
 * - 每行 26px 表格对齐：圆点 | 说明 + 分支标签牌 | 作者 | YYYY/MM/DD HH:mm | 短哈希；随宽度自适应隐藏次要列；
 * - 支持 ⌘/Ctrl 增减多选、Shift 连选、⌘A 全选与 Esc 清空（多选态不持久化）。
 */
import { SEARCH_AUTO_PAGES_MAX, shouldAutoContinueSearch, shouldAutoLoadMore } from "../core/branch-history.ts";
import { formatCount, formatRelativeTime, shortOid } from "../core/format.ts";
import { filterLoadedCommits, formatCommitTimestamp, indexRefsByOid } from "../core/git-layout.ts";
import type { ClassifiedGitStatus } from "../core/git-status.ts";
import {
  applySelectionClick, emptySelection, orderedSelectedIds, pruneSelection,
  selectAllIds, singleSelection, type MultiSelectState,
} from "../core/multi-select.ts";
import type { WorkspaceCommit, WorkspaceRef } from "../sdk/deskmate.ts";
import { el, icon, iconButton, type IconName } from "./icons.ts";
import { bindListKeys } from "./list-keys.ts";
import { buildStateView } from "./page-runtime.ts";
import { VirtualList } from "./virtual-list.ts";

const COMMIT_ROW_HEIGHT = 26;

export interface CommitBranchChip {
  icon: IconName;
  label: string;
  title: string;
  isForeign: boolean;
  compareText?: string;
  compareTitle?: string;
  loading?: boolean;
}

type CommitTableEntry =
  | { kind: "changes"; total: number; summary: string }
  | { kind: "commit"; commit: WorkspaceCommit }
  | { kind: "pager"; hasMore: boolean; loading: boolean; loadedCount: number; shownCount: number; filtering: boolean; error?: string };

interface CommitListCallbacks {
  onSelectUncommitted: () => void;
  onSelectCommits: (commits: WorkspaceCommit[], openOverlay: boolean) => void;
  onLoadMore: () => void;
  /** 读提交历史失败的卡片上的重试 */
  onRetry: () => void;
  onReturnCurrent: () => void;
  onScroll: (top: number) => void;
}

export class GitCommitListView {
  readonly rootEl = el("div", "commit-pane");
  private readonly headEl = el("div", "col-head commit-head");
  private readonly searchInput: HTMLInputElement;
  private readonly searchClearBtn: HTMLButtonElement;
  private readonly branchChipWrap = el("div", "commit-branch-wrap");
  private readonly selBadge = Object.assign(el("span", "sel-count-pill mono"), { hidden: true });
  private readonly listEl = el("div", "git-vlist commit-vlist");

  private vlist: VirtualList<CommitTableEntry> | null = null;
  private readonly callbacks: CommitListCallbacks;
  private readonly resizeObserver: ResizeObserver;
  private readonly unbindKeys: () => void;
  private entries: CommitTableEntry[] = [];

  private isSubdir = false;
  private allCommits: readonly WorkspaceCommit[] = [];
  private visibleCommits: WorkspaceCommit[] = [];
  private refsByOid = new Map<string, WorkspaceRef[]>();
  private classified: ClassifiedGitStatus | null = null;
  private banner?: CommitBranchChip;
  private hasCompare = false;
  private uniqueOids: ReadonlySet<string> = new Set();
  private hasMore = false;
  private loadingMore = false;
  private error?: string;
  private uncommittedActive = false;
  private searchQuery = "";
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** 现在这个搜索词已经自动往下翻了几页 */
  private autoPages = 0;
  private autoPagesQuery = "";
  private selection: MultiSelectState = emptySelection();

  constructor(callbacks: CommitListCallbacks) {
    this.callbacks = callbacks;

    const searchBox = el("div", "filter-box commit-search-box");
    searchBox.appendChild(icon("search", "ic-xs filter-ic"));
    this.searchInput = document.createElement("input");
    this.searchInput.type = "search";
    this.searchInput.className = "filter-input";
    this.searchInput.placeholder = "文本或哈希";
    this.searchInput.setAttribute("aria-label", "按说明、作者或提交号搜索提交");
    this.searchClearBtn = iconButton("x", "清空提交搜索", () => this.clearSearch(), "filter-clear");
    this.searchClearBtn.hidden = true;
    searchBox.append(this.searchInput, this.searchClearBtn);
    this.headEl.append(searchBox, this.branchChipWrap, this.selBadge);

    this.searchInput.addEventListener("input", () => {
      const val = this.searchInput.value;
      this.searchClearBtn.hidden = val.length === 0;
      if (this.searchTimer !== null) clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.searchTimer = null;
        this.searchQuery = this.searchInput.value;
        this.rebuild(false);
      }, 90);
    });
    this.searchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && this.searchInput.value) {
        ev.preventDefault();
        this.clearSearch();
      }
    });

    this.listEl.setAttribute("role", "listbox");
    this.listEl.setAttribute("aria-label", "Git 提交历史列表");
    this.listEl.setAttribute("aria-multiselectable", "true");
    this.listEl.addEventListener("keydown", (ev) => this.handleKeyDown(ev));
    // ↑ ↓ Home End PageUp PageDown 在提交之间走，回车 / 空格选中（按钮自己的点击）。
    // 以前每一行都是 Tab 停靠点、没有方向键：加载了几千条就要按几千下 Tab 才出得去
    this.unbindKeys = bindListKeys(this.listEl, {
      list: () => this.vlist,
      count: () => this.entries.length,
      rowAt: (i) => {
        const e = this.entries[i];
        return e ? { depth: 0, expandable: false, expanded: false, interactive: e.kind !== "pager" } : undefined;
      },
    });
    this.listEl.addEventListener("scroll", () => {
      this.callbacks.onScroll(this.listEl.scrollTop);
      if (
        shouldAutoLoadMore({
          scrollTop: this.listEl.scrollTop,
          clientHeight: this.listEl.clientHeight,
          scrollHeight: this.listEl.scrollHeight,
          hasMore: this.hasMore,
          loading: this.loadingMore,
          hasError: Boolean(this.error),
        })
      ) {
        this.callbacks.onLoadMore();
      }
    }, { passive: true });

    this.resizeObserver = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? this.rootEl.clientWidth;
      this.rootEl.classList.toggle("hide-author", w < 540);
      this.rootEl.classList.toggle("hide-time", w < 440);
      this.rootEl.classList.toggle("hide-oid", w < 300);
    });
    this.resizeObserver.observe(this.rootEl);

    this.rootEl.append(this.headEl, this.listEl);
  }

  get scrollTop(): number { return this.listEl.scrollTop; }
  setScrollTop(top: number): void { this.listEl.scrollTop = Math.max(0, top); }
  totalRowCount(): number { return this.visibleCommits.length; }
  mountedRowCount(): number { return this.vlist?.mountedRowCount() ?? 0; }
  /** 选中的提交（按历史里的先后）。被搜索词筛掉、这会儿没显示的也算：它们还选着 */
  selectedOids(): string[] {
    return orderedSelectedIds(this.selection, this.allCommits.map((c) => c.oid));
  }

  setSearch(query: string): void {
    this.searchInput.value = query;
    this.searchClearBtn.hidden = query.length === 0;
    this.searchQuery = query;
    this.rebuild(false);
  }

  setSelectedOids(oids: readonly string[], uncommittedActive = false): void {
    this.uncommittedActive = uncommittedActive;
    if (uncommittedActive) {
      this.selection = emptySelection();
    } else {
      this.selection = { selectedIds: new Set(oids), anchorId: oids[0] ?? null };
    }
    this.syncSelectionVisuals();
  }

  clearSelection(): void {
    if (this.selection.selectedIds.size <= 1) return;
    const first = this.selectedOids()[0];
    this.selection = first ? singleSelection(first) : emptySelection();
    this.syncSelectionVisuals();
    this.emitSelection(false);
  }

  update(opts: {
    isSubdir: boolean;
    commits: readonly WorkspaceCommit[];
    refs: readonly WorkspaceRef[];
    classified: ClassifiedGitStatus;
    uncommittedActive: boolean;
    selectedOids: readonly string[];
    hasMore: boolean;
    loadingMore: boolean;
    banner: CommitBranchChip;
    hasCompare: boolean;
    uniqueOids?: ReadonlySet<string>;
    error?: string;
    preserveScroll?: boolean;
  }): void {
    this.isSubdir = opts.isSubdir;
    this.allCommits = opts.commits;
    this.refsByOid = indexRefsByOid(opts.refs);
    this.classified = opts.classified;
    this.uncommittedActive = opts.uncommittedActive;
    this.hasMore = opts.hasMore;
    this.loadingMore = opts.loadingMore;
    this.banner = opts.banner;
    this.hasCompare = opts.hasCompare;
    this.uniqueOids = opts.uniqueOids ?? new Set();
    this.error = opts.error;
    if (opts.uncommittedActive) {
      this.selection = emptySelection();
    } else if (opts.selectedOids.length > 0) {
      const anchor = this.selection.anchorId && opts.selectedOids.includes(this.selection.anchorId)
        ? this.selection.anchorId
        : opts.selectedOids[0]!;
      this.selection = { selectedIds: new Set(opts.selectedOids), anchorId: anchor };
    } else {
      this.selection = emptySelection();
    }
    this.renderBranchChip();
    this.rebuild(opts.preserveScroll ?? true);
  }

  dispose(): void {
    if (this.searchTimer !== null) clearTimeout(this.searchTimer);
    this.resizeObserver.disconnect();
    this.unbindKeys();
    this.disposeVList();
  }

  private disposeVList(): void { this.vlist?.dispose(); this.vlist = null; }

  private clearSearch(): void {
    if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null; }
    this.searchInput.value = "";
    this.searchClearBtn.hidden = true;
    this.searchQuery = "";
    this.rebuild(false);
  }

  private renderBranchChip(): void {
    const b = this.banner;
    if (!b) { this.branchChipWrap.replaceChildren(); return; }
    const pill = el("span", `branch-filter-pill mono${b.isForeign ? " is-foreign" : ""}${b.loading ? " is-loading" : ""}`);
    pill.title = b.title;
    pill.append(
      el("span", "bfp-prefix", "分支:"),
      el("span", "bfp-name", b.label),
    );
    if (b.isForeign) {
      const xBtn = document.createElement("button");
      xBtn.type = "button";
      xBtn.className = "bfp-clear";
      xBtn.title = "回到当前分支";
      xBtn.setAttribute("aria-label", "回到当前分支");
      xBtn.appendChild(icon("x", "ic-xs"));
      xBtn.addEventListener("click", (ev) => { ev.stopPropagation(); this.callbacks.onReturnCurrent(); });
      pill.appendChild(xBtn);
    }
    const nodes: HTMLElement[] = [pill];
    if (b.isForeign && b.compareText) {
      const cmp = el("span", "history-cmp-pill mono", b.compareText);
      if (b.compareTitle) cmp.title = b.compareTitle;
      nodes.push(cmp);
    }
    this.branchChipWrap.replaceChildren(...nodes);
  }

  private syncSelectionVisuals(): void {
    const multiCount = this.selection.selectedIds.size;
    this.selBadge.hidden = multiCount <= 1;
    if (multiCount > 1) this.selBadge.textContent = `已选 ${formatCount(multiCount)}`;
    this.vlist?.patchMounted((node, entry) => {
      if (entry.kind === "changes") node.classList.toggle("is-active", this.uncommittedActive);
      else if (entry.kind === "commit") {
        const on = !this.uncommittedActive && this.selection.selectedIds.has(entry.commit.oid);
        node.classList.toggle("is-active", on);
        node.classList.toggle("is-multi", on && multiCount > 1);
        node.setAttribute("aria-selected", String(on));
      }
    });
  }

  private rebuild(preserveScroll: boolean): void {
    this.listEl.classList.toggle("is-switching", Boolean(this.banner?.loading));
    if (this.isSubdir) {
      this.disposeVList();
      this.entries = [];
      this.visibleCommits = [];
      this.listEl.replaceChildren(buildStateView({
        iconName: "git-commit", tone: "warn", title: "子目录项目不展示整仓提交历史",
        desc: "当前项目位于 Git 仓库子目录中，请点击未提交改动查看文件差异。",
      }));
      return;
    }

    const filtering = this.searchQuery.trim().length > 0;
    this.visibleCommits = filterLoadedCommits(this.allCommits, this.searchQuery);
    // 只剪掉已经不在历史里的；被搜索词筛掉的不动——以前搜索会把筛掉的已选提交悄悄剪掉又不告诉页面：
    // 列表里没有高亮，右栏还显示着它，清空搜索后也不恢复高亮
    const validIds = new Set(this.allCommits.map((c) => c.oid));
    this.selection = pruneSelection(this.selection, validIds);
    const multiCount = this.selection.selectedIds.size;
    this.selBadge.hidden = multiCount <= 1;
    if (multiCount > 1) this.selBadge.textContent = `已选 ${formatCount(multiCount)}`;

    const entries: CommitTableEntry[] = [];
    const totalChanges = this.classified?.totalChanges ?? 0;
    if (!filtering && !this.banner?.isForeign && totalChanges > 0 && this.classified) {
      const parts: string[] = [];
      if (this.classified.unmerged.length) parts.push(`冲突 ${this.classified.unmerged.length}`);
      if (this.classified.staged.length) parts.push(`暂存 ${this.classified.staged.length}`);
      if (this.classified.unstaged.length) parts.push(`未暂存 ${this.classified.unstaged.length}`);
      if (this.classified.untracked.length) parts.push(`未跟踪 ${this.classified.untracked.length}`);
      entries.push({ kind: "changes", total: totalChanges, summary: parts.join(" · ") });
    }

    if (this.allCommits.length === 0 && entries.length === 0) {
      this.disposeVList();
      this.entries = [];
      this.listEl.replaceChildren(this.error
        ? buildStateView({
            iconName: "alert", tone: "danger", title: "读取提交历史失败", desc: this.error,
            extra: [iconButton("refresh", "重新读取提交历史", () => this.callbacks.onRetry())],
          })
        : buildStateView({ iconName: "git-commit", title: "暂无提交历史", desc: "该分支目前还没有提交记录。" }));
      return;
    }

    for (const commit of this.visibleCommits) entries.push({ kind: "commit", commit });
    entries.push({
      kind: "pager",
      hasMore: this.hasMore,
      loading: this.loadingMore,
      loadedCount: this.allCommits.length,
      shownCount: this.visibleCommits.length,
      filtering,
      ...(this.error ? { error: this.error } : {}),
    });

    if (!this.vlist) {
      this.listEl.replaceChildren();
      this.vlist = new VirtualList<CommitTableEntry>({
        container: this.listEl,
        rowHeight: COMMIT_ROW_HEIGHT,
        overscan: 8,
        renderRow: (e) => this.renderRow(e),
        keyOf: (e) => (e.kind === "commit" ? e.commit.oid : e.kind),
        roving: true,
        onClick: (e, _idx, ev) => this.handleRowClick(e, ev),
      });
    }
    this.entries = entries;
    this.vlist.setItems(entries, preserveScroll);

    // 搜索结果没铺满一屏时滚不动，自动加载触发不了：自己接着往更早的翻（每个词有上限）
    if (this.autoPagesQuery !== this.searchQuery) { this.autoPagesQuery = this.searchQuery; this.autoPages = 0; }
    if (shouldAutoContinueSearch({
      filtering, hasMore: this.hasMore, loading: this.loadingMore, hasError: Boolean(this.error),
      rows: entries.length, rowHeight: COMMIT_ROW_HEIGHT, viewHeight: this.listEl.clientHeight, autoPages: this.autoPages,
    })) {
      this.autoPages++;
      queueMicrotask(() => this.callbacks.onLoadMore());
    }
  }

  private handleRowClick(entry: CommitTableEntry, ev: MouseEvent): void {
    if (entry.kind === "changes") {
      this.uncommittedActive = true;
      this.selection = emptySelection();
      this.syncSelectionVisuals();
      this.callbacks.onSelectUncommitted();
      return;
    }
    if (entry.kind !== "commit") return;
    this.uncommittedActive = false;
    const orderedIds = this.visibleCommits.map((c) => c.oid);
    const hasMod = ev.metaKey || ev.ctrlKey || ev.shiftKey;
    this.selection = hasMod
      ? applySelectionClick(this.selection, orderedIds, entry.commit.oid, {
          metaKey: ev.metaKey, ctrlKey: ev.ctrlKey, shiftKey: ev.shiftKey,
        })
      : singleSelection(entry.commit.oid);
    this.syncSelectionVisuals();
    this.emitSelection(!hasMod);
  }

  private emitSelection(openOverlay: boolean): void {
    const picked = this.allCommits.filter((c) => this.selection.selectedIds.has(c.oid));
    this.callbacks.onSelectCommits(picked, openOverlay);
  }

  private handleKeyDown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "a") {
      ev.preventDefault();
      this.uncommittedActive = false;
      this.selection = selectAllIds(this.visibleCommits.map((c) => c.oid));
      this.syncSelectionVisuals();
      this.emitSelection(false);
      return;
    }
    if (ev.key === "Escape" && this.selection.selectedIds.size > 1) {
      ev.preventDefault();
      this.clearSelection();
    }
  }

  private renderRow(entry: CommitTableEntry): HTMLElement {
    if (entry.kind === "changes") {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `commit-trow is-changes-row${this.uncommittedActive ? " is-active" : ""}`;
      row.title = `未提交的改动（${entry.summary}）· 点击在右侧查看全部改动文件`;
      const dotCol = el("span", "ct-dot-col");
      dotCol.appendChild(el("span", "commit-dot is-changes-dot"));
      const subj = el("span", "ct-subj");
      subj.append(
        el("span", "ct-changes-title", "未提交的改动"),
        el("span", "ct-changes-badge mono", formatCount(entry.total)),
        el("span", "ct-changes-meta", entry.summary),
      );
      row.append(dotCol, subj);
      return row;
    }

    if (entry.kind === "pager") {
      const pager = el("div", "history-pager");
      if (entry.hasMore) {
        const label = entry.filtering ? "加载更早提交继续查找" : "加载更早提交";
        const moreBtn = iconButton("more-down", label, () => { if (!entry.loading) this.callbacks.onLoadMore(); }, "pager-ibtn");
        moreBtn.disabled = entry.loading;
        const hint = entry.error
          ? `加载失败：${entry.error}`
          : entry.loading
            ? "正在加载更早提交…"
            : entry.filtering
              ? `已在最近 ${formatCount(entry.loadedCount)} 条中匹配 ${formatCount(entry.shownCount)} 条${this.autoPages >= SEARCH_AUTO_PAGES_MAX ? "，先找到这里" : ""}，可继续向下查找`
              : `已加载 ${formatCount(entry.loadedCount, { partial: true })}`;
        pager.append(moreBtn, el("span", `pager-hint mono${entry.error ? " tone-danger" : ""}`, hint));
      } else {
        const text = entry.filtering
          ? `共匹配 ${formatCount(entry.shownCount, { total: entry.loadedCount })} 条提交`
          : `已显示全部 ${formatCount(entry.loadedCount)} 条提交`;
        pager.appendChild(el("span", "pager-hint mono", text));
      }
      return pager;
    }

    const c = entry.commit;
    const isUnique = this.hasCompare && this.uniqueOids.has(c.oid);
    const isShared = this.hasCompare && !isUnique;
    const isSelected = !this.uncommittedActive && this.selection.selectedIds.has(c.oid);
    const isMulti = isSelected && this.selection.selectedIds.size > 1;
    const ts = formatCommitTimestamp(c.time);

    const row = document.createElement("button");
    row.type = "button";
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(isSelected));
    row.className = [
      "commit-trow",
      isSelected ? "is-active" : "",
      isMulti ? "is-multi" : "",
      isUnique ? "is-unique" : "",
      isShared ? "is-shared" : "",
    ].filter(Boolean).join(" ");
    row.title = `${c.oid}\n${c.subject}\n${c.author} <${c.email}> · ${ts}（${formatRelativeTime(c.time)}）${isUnique ? "\n（仅此分支独有提交）" : ""}`;

    const dotCol = el("span", "ct-dot-col");
    if (c.parents.length > 1) {
      dotCol.appendChild(icon("git-merge", `ic-xs commit-merge-ic${isUnique ? " is-unique" : ""}`));
    } else {
      dotCol.appendChild(el("span", `commit-dot${isUnique ? " is-unique" : isShared ? " is-shared" : ""}`));
    }

    const subjCol = el("span", "ct-subj");
    const refTags = this.refsByOid.get(c.oid);
    if (refTags?.length) {
      for (const r of refTags.slice(0, 2)) {
        const tag = el("span", `ct-ref-pill mono${r.current ? " is-current" : r.remote ? " is-remote" : ""}`, r.name);
        subjCol.appendChild(tag);
      }
      if (refTags.length > 2) {
        subjCol.appendChild(el("span", "ct-ref-more mono", `+${refTags.length - 2}`));
      }
    }
    subjCol.appendChild(el("span", "ct-subj-text", c.subject || "(无提交说明)"));

    row.append(
      dotCol,
      subjCol,
      el("span", "ct-author", c.author),
      el("span", "ct-time mono", ts),
      el("span", "ct-oid mono", shortOid(c.oid)),
    );
    return row;
  }
}
