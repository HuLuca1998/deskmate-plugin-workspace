import {
  clampTreeWidth,
  classifyTreeItemIcon,
  TREE_DEFAULT_WIDTH,
} from "../core/files-state.ts";
import type { FlatTreeRow } from "../core/tree.ts";
import { el, icon, iconButton } from "./icons.ts";
import { VirtualList } from "./virtual-list.ts";

const TREE_ROW_HEIGHT = 26;

export interface TreePaneCallbacks {
  onFilterChange: (query: string) => void;
  onToggleIgnored: () => void;
  onCollapseAll: () => void;
  onDismissDrawer: () => void;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (filePath: string) => void;
}

/**
 * 右侧文件树面板：包含顶部筛选与工具按钮、固定行高虚拟滚动树、窄屏抽屉遮罩与拖拽调宽分隔条。
 */
export class FilesTreePane {
  readonly resizerEl: HTMLElement;
  readonly scrimEl: HTMLElement;
  readonly paneEl: HTMLElement;

  private readonly filterInput: HTMLInputElement;
  private readonly ignoredBtn: HTMLButtonElement;
  private readonly footEl: HTMLElement;
  private readonly vlist: VirtualList<FlatTreeRow>;
  private readonly callbacks: TreePaneCallbacks;

  private selectedPath: string | null = null;
  private treeWidth = TREE_DEFAULT_WIDTH;
  private canResize = true;

  constructor(callbacks: TreePaneCallbacks) {
    this.callbacks = callbacks;

    this.resizerEl = el("div", "split-resizer");
    this.resizerEl.setAttribute("role", "separator");
    this.resizerEl.setAttribute("aria-orientation", "vertical");
    this.resizerEl.setAttribute("aria-label", "调整文件树宽度");

    this.scrimEl = el("div", "drawer-scrim");
    this.scrimEl.addEventListener("click", () => callbacks.onDismissDrawer());

    this.paneEl = el("aside", "tree-pane");
    this.paneEl.setAttribute("aria-label", "项目文件树");
    const treeHead = el("div", "tree-head");

    const filterBox = el("div", "tree-filter-box");
    filterBox.appendChild(icon("search", "ic-xs tree-filter-ic"));
    this.filterInput = document.createElement("input");
    this.filterInput.type = "search";
    this.filterInput.className = "tree-filter-input";
    this.filterInput.placeholder = "筛选已展开文件…";
    this.filterInput.setAttribute("aria-label", "筛选已展开的文件与目录");
    this.filterInput.addEventListener("input", () => {
      callbacks.onFilterChange(this.filterInput.value);
    });
    filterBox.appendChild(this.filterInput);

    this.ignoredBtn = iconButton("eye-off", "显示或隐藏被 Git 忽略的文件", () => {
      callbacks.onToggleIgnored();
    });
    const collapseAllBtn = iconButton("collapse-all", "全部折叠目录", () => {
      callbacks.onCollapseAll();
    });
    treeHead.append(filterBox, this.ignoredBtn, collapseAllBtn);

    const listEl = el("div", "tree-list");
    listEl.setAttribute("role", "tree");
    this.footEl = el("div", "tree-foot mono");
    this.paneEl.append(treeHead, listEl, this.footEl);

    this.vlist = new VirtualList<FlatTreeRow>({
      container: listEl,
      rowHeight: TREE_ROW_HEIGHT,
      overscan: 4,
      renderRow: (row) => this.renderRow(row),
    });

    this.bindResizeDrag();
  }

  renderRows(
    rows: readonly FlatTreeRow[],
    selectedPath: string | null,
    totalChanges: number,
    preserveScroll: boolean,
  ): void {
    this.selectedPath = selectedPath;
    this.vlist.setItems(rows, preserveScroll);
    const changedHint = totalChanges > 0 ? ` · ${totalChanges} 处改动` : "";
    this.footEl.textContent = `${rows.length.toLocaleString()} 项${changedHint}`;
  }

  scrollToIndex(index: number): void {
    this.vlist.scrollToIndex(index);
  }

  mountedRowCount(): number {
    return this.vlist.mountedRowCount();
  }

  clearFilter(): void {
    this.filterInput.value = "";
  }

  syncIgnoredButton(showIgnored: boolean): void {
    this.ignoredBtn.classList.toggle("is-on", showIgnored);
    this.ignoredBtn.replaceChildren(icon(showIgnored ? "eye" : "eye-off"));
    const label = showIgnored
      ? "当前显示被 Git 忽略的文件（点击隐藏）"
      : "当前隐藏被 Git 忽略的文件（点击显示）";
    this.ignoredBtn.title = label;
    this.ignoredBtn.setAttribute("aria-label", label);
  }

  syncLayout(isNarrow: boolean, treeOpenWide: boolean, drawerOpen: boolean): void {
    this.canResize = !isNarrow && treeOpenWide;
    this.paneEl.classList.toggle("is-hidden", !isNarrow && !treeOpenWide);
    this.paneEl.classList.toggle("is-drawer-open", isNarrow && drawerOpen);
    this.scrimEl.classList.toggle("is-open", isNarrow && drawerOpen);
    this.resizerEl.hidden = !this.canResize;
    this.paneEl.style.width = isNarrow ? "" : `${this.treeWidth}px`;
  }

  dispose(): void {
    this.vlist.dispose();
  }

  private bindResizeDrag(): void {
    this.resizerEl.addEventListener("pointerdown", (startEv) => {
      if (!this.canResize) return;
      startEv.preventDefault();
      const startX = startEv.clientX;
      const startW = this.treeWidth;
      this.resizerEl.classList.add("is-dragging");
      document.body.classList.add("is-resizing");

      const onMove = (ev: PointerEvent) => {
        this.treeWidth = clampTreeWidth(startW, startX - ev.clientX);
        this.paneEl.style.width = `${this.treeWidth}px`;
      };
      const onUp = () => {
        this.resizerEl.classList.remove("is-dragging");
        document.body.classList.remove("is-resizing");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  private renderRow(row: FlatTreeRow): HTMLElement {
    if (row.kind === "notice") {
      const notice = el("div", "tree-row is-notice");
      notice.style.paddingLeft = `${10 + row.depth * 14}px`;
      notice.appendChild(el("span", "tree-name", row.name));
      return notice;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tree-row";
    btn.setAttribute("role", "treeitem");
    if (row.kind === "dir") btn.setAttribute("aria-expanded", String(row.expanded));
    if (row.path === this.selectedPath) btn.classList.add("is-selected");
    if (row.ignored) btn.classList.add("is-ignored");
    if (row.gitTone) btn.classList.add(`tone-${row.gitTone}`);
    btn.style.paddingLeft = `${8 + row.depth * 14}px`;
    btn.title = row.path;

    if (row.kind === "dir") {
      const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
      chev.appendChild(icon("chevron-right", "ic-xs"));
      btn.appendChild(chev);
    } else {
      btn.appendChild(el("span", "tree-chev-pad"));
    }

    btn.appendChild(
      icon(classifyTreeItemIcon(row), `ic-sm tree-ic${row.kind === "dir" ? " is-dir" : ""}`),
    );
    btn.appendChild(el("span", "tree-name", row.name));

    if (row.loading) {
      btn.appendChild(el("span", "tree-loading", "…"));
    } else if (row.gitBadge && !row.ignored) {
      btn.appendChild(el("span", `tree-badge mono tone-${row.gitTone ?? "warn"}`, row.gitBadge));
    } else if (row.dirtyDot) {
      const dot = el("span", `tree-dirty-dot dot-${row.dirtyDot}`);
      dot.title = "此目录内有未提交改动";
      btn.appendChild(dot);
    }

    btn.addEventListener("click", () => {
      if (row.kind === "dir") {
        this.callbacks.onToggleDir(row.path);
      } else {
        this.callbacks.onSelectFile(row.path);
      }
    });

    return btn;
  }
}
