import { clampTreeWidth, classifyTreeItemIcon, TREE_DEFAULT_WIDTH } from "../core/files-state.js";
import { el, icon, iconButton } from "./icons.js";
import { VirtualList } from "./virtual-list.js";
const TREE_ROW_HEIGHT = 26;
/**
 * 右侧文件树面板：顶部防抖筛选、26px 虚拟树（键盘方向键导航 + aria-level/selected）、
 * 跟随行柔闪、窄屏 inert 抽屉与指针捕获调宽分隔条。
 */
export class FilesTreePane {
    resizerEl;
    scrimEl;
    paneEl;
    listEl;
    filterInput;
    ignoredBtn;
    footEl;
    vlist;
    callbacks;
    rows = [];
    selectedPath = null;
    flashedPath = null;
    flashTimer = null;
    filterTimer = null;
    treeWidth = TREE_DEFAULT_WIDTH;
    canResize = true;
    progScrollUntil = 0;
    constructor(callbacks) {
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
            if (this.filterTimer !== null)
                clearTimeout(this.filterTimer);
            this.filterTimer = setTimeout(() => { this.filterTimer = null; callbacks.onFilterChange(this.filterInput.value); }, 100);
        });
        filterBox.appendChild(this.filterInput);
        this.ignoredBtn = iconButton("eye-off", "显示或隐藏被 Git 忽略的文件", () => callbacks.onToggleIgnored());
        const collapseAllBtn = iconButton("collapse-all", "全部折叠目录", () => callbacks.onCollapseAll());
        treeHead.append(filterBox, this.ignoredBtn, collapseAllBtn);
        this.listEl = el("div", "tree-list");
        this.listEl.setAttribute("role", "tree");
        this.footEl = el("div", "tree-foot mono");
        this.paneEl.append(treeHead, this.listEl, this.footEl);
        const markUser = () => this.callbacks.onUserInteract();
        this.paneEl.addEventListener("pointerdown", markUser, { passive: true });
        this.paneEl.addEventListener("wheel", markUser, { passive: true });
        this.paneEl.addEventListener("keydown", markUser);
        this.listEl.addEventListener("scroll", () => { if (performance.now() > this.progScrollUntil)
            markUser(); }, { passive: true });
        this.listEl.addEventListener("keydown", (ev) => this.handleTreeKeyDown(ev));
        this.vlist = new VirtualList({
            container: this.listEl, rowHeight: TREE_ROW_HEIGHT, overscan: 4,
            renderRow: (row) => this.renderRow(row),
            onClick: (row) => {
                if (row.kind === "notice")
                    return;
                if (row.kind === "dir")
                    this.callbacks.onToggleDir(row.path);
                else
                    this.callbacks.onSelectFile(row.path);
            },
        });
        this.bindResizeDrag();
    }
    getTreeWidth() { return this.treeWidth; }
    setTreeWidth(width) {
        this.treeWidth = clampTreeWidth(width, 0);
        if (this.canResize)
            this.paneEl.style.width = `${this.treeWidth}px`;
    }
    renderRows(rows, selectedPath, totalChanges, preserveScroll) {
        this.rows = rows;
        this.selectedPath = selectedPath;
        this.progScrollUntil = performance.now() + 120;
        this.vlist.setItems(rows, preserveScroll);
        this.footEl.textContent = `${rows.length.toLocaleString()} 项${totalChanges > 0 ? ` · ${totalChanges} 处改动` : ""}`;
    }
    scrollToIndex(index) {
        this.progScrollUntil = performance.now() + 200;
        this.vlist.scrollToIndex(index);
    }
    setSelectedPath(selectedPath) {
        if (this.selectedPath === selectedPath)
            return;
        this.selectedPath = selectedPath;
        this.vlist.patchMounted((node, row) => {
            if (row.kind === "notice")
                return;
            const sel = row.path === selectedPath;
            node.classList.toggle("is-selected", sel);
            node.setAttribute("aria-selected", String(sel));
        });
    }
    flashPath(relPath) {
        if (this.flashTimer !== null) {
            clearTimeout(this.flashTimer);
            this.flashTimer = null;
        }
        this.flashedPath = relPath;
        this.vlist.patchMounted((node, row) => node.classList.toggle("is-follow-flash", row.path === relPath));
        if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
            this.flashTimer = setTimeout(() => {
                this.flashTimer = null;
                this.flashedPath = null;
                this.vlist.patchMounted((node) => node.classList.remove("is-follow-flash"));
            }, 620);
        }
    }
    mountedRowCount() { return this.vlist.mountedRowCount(); }
    clearFilter() {
        if (this.filterTimer !== null) {
            clearTimeout(this.filterTimer);
            this.filterTimer = null;
        }
        this.filterInput.value = "";
    }
    syncIgnoredButton(showIgnored) {
        this.ignoredBtn.classList.toggle("is-on", showIgnored);
        this.ignoredBtn.replaceChildren(icon(showIgnored ? "eye" : "eye-off"));
        const label = showIgnored ? "当前显示被 Git 忽略的文件（点击隐藏）" : "当前隐藏被 Git 忽略的文件（点击显示）";
        this.ignoredBtn.title = label;
        this.ignoredBtn.setAttribute("aria-label", label);
    }
    syncLayout(isNarrow, treeOpenWide, drawerOpen) {
        this.canResize = !isNarrow && treeOpenWide;
        this.paneEl.classList.toggle("is-hidden", !isNarrow && !treeOpenWide);
        this.paneEl.classList.toggle("is-drawer-open", isNarrow && drawerOpen);
        this.scrimEl.classList.toggle("is-open", isNarrow && drawerOpen);
        this.paneEl.inert = isNarrow ? !drawerOpen : !treeOpenWide;
        this.resizerEl.hidden = !this.canResize;
        this.paneEl.style.width = isNarrow ? "" : `${this.treeWidth}px`;
    }
    dispose() {
        if (this.flashTimer !== null)
            clearTimeout(this.flashTimer);
        if (this.filterTimer !== null)
            clearTimeout(this.filterTimer);
        this.vlist.dispose();
    }
    focusRowAt(index) {
        if (index < 0 || index >= this.rows.length)
            return;
        this.scrollToIndex(index);
        this.vlist.getMountedNode(index)?.focus();
    }
    handleTreeKeyDown(ev) {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement.closest("[data-vidx]") : null;
        if (!active || !this.listEl.contains(active))
            return;
        const idx = Number(active.dataset.vidx);
        const cur = Number.isInteger(idx) ? this.rows[idx] : undefined;
        if (!cur)
            return;
        const findStep = (start, delta) => {
            for (let i = start + delta; i >= 0 && i < this.rows.length; i += delta) {
                if (this.rows[i]?.kind !== "notice")
                    return i;
            }
            return -1;
        };
        if (ev.key === "ArrowDown") {
            ev.preventDefault();
            this.focusRowAt(findStep(idx, 1));
        }
        else if (ev.key === "ArrowUp") {
            ev.preventDefault();
            this.focusRowAt(findStep(idx, -1));
        }
        else if (ev.key === "Home") {
            ev.preventDefault();
            this.focusRowAt(findStep(-1, 1));
        }
        else if (ev.key === "End") {
            ev.preventDefault();
            this.focusRowAt(findStep(this.rows.length, -1));
        }
        else if (ev.key === "ArrowRight") {
            ev.preventDefault();
            if (cur.kind === "dir" && !cur.expanded)
                this.callbacks.onToggleDir(cur.path);
            else if (cur.kind === "dir" && cur.expanded)
                this.focusRowAt(findStep(idx, 1));
        }
        else if (ev.key === "ArrowLeft") {
            ev.preventDefault();
            if (cur.kind === "dir" && cur.expanded)
                this.callbacks.onToggleDir(cur.path);
            else {
                for (let i = idx - 1; i >= 0; i--) {
                    if (this.rows[i].depth < cur.depth) {
                        this.focusRowAt(i);
                        break;
                    }
                }
            }
        }
    }
    bindResizeDrag() {
        let draggingId = null;
        let startX = 0;
        let startW = this.treeWidth;
        const finish = () => {
            if (draggingId === null)
                return;
            try {
                this.resizerEl.releasePointerCapture(draggingId);
            }
            catch { /* 已释放 */ }
            draggingId = null;
            this.resizerEl.classList.remove("is-dragging");
            document.body.classList.remove("is-resizing");
            this.callbacks.onWidthCommit?.(this.treeWidth);
        };
        this.resizerEl.addEventListener("pointerdown", (startEv) => {
            if (!this.canResize)
                return;
            startEv.preventDefault();
            draggingId = startEv.pointerId;
            startX = startEv.clientX;
            startW = this.treeWidth;
            try {
                this.resizerEl.setPointerCapture(startEv.pointerId);
            }
            catch { /* 降级 */ }
            this.resizerEl.classList.add("is-dragging");
            document.body.classList.add("is-resizing");
        });
        this.resizerEl.addEventListener("pointermove", (ev) => {
            if (draggingId !== ev.pointerId)
                return;
            this.treeWidth = clampTreeWidth(startW, startX - ev.clientX);
            this.paneEl.style.width = `${this.treeWidth}px`;
        });
        this.resizerEl.addEventListener("pointerup", finish);
        this.resizerEl.addEventListener("pointercancel", finish);
        this.resizerEl.addEventListener("lostpointercapture", finish);
    }
    renderRow(row) {
        if (row.kind === "notice") {
            const notice = el("div", "tree-row is-notice");
            notice.style.paddingLeft = `${10 + row.depth * 14}px`;
            notice.appendChild(el("span", "tree-name", row.name));
            return notice;
        }
        const sel = row.path === this.selectedPath;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tree-row";
        btn.setAttribute("role", "treeitem");
        btn.setAttribute("aria-level", String(row.depth + 1));
        btn.setAttribute("aria-selected", String(sel));
        if (row.kind === "dir")
            btn.setAttribute("aria-expanded", String(row.expanded));
        if (sel)
            btn.classList.add("is-selected");
        if (row.path === this.flashedPath)
            btn.classList.add("is-follow-flash");
        if (row.ignored)
            btn.classList.add("is-ignored");
        if (row.gitTone)
            btn.classList.add(`tone-${row.gitTone}`);
        btn.style.paddingLeft = `${8 + row.depth * 14}px`;
        btn.title = row.path;
        if (row.kind === "dir") {
            const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
            chev.appendChild(icon("chevron-right", "ic-xs"));
            btn.appendChild(chev);
        }
        else {
            btn.appendChild(el("span", "tree-chev-pad"));
        }
        btn.append(icon(classifyTreeItemIcon(row), `ic-sm tree-ic${row.kind === "dir" ? " is-dir" : ""}`), el("span", "tree-name", row.name));
        if (row.loading) {
            btn.appendChild(el("span", "tree-loading", "…"));
        }
        else if (row.gitBadge && !row.ignored) {
            btn.appendChild(el("span", `tree-badge mono tone-${row.gitTone ?? "warn"}`, row.gitBadge));
        }
        else if (row.dirtyDot) {
            const meta = el("span", "tree-dirty-meta");
            if (row.dirtyCount && row.dirtyCount > 0)
                meta.appendChild(el("span", `tree-dirty-count mono tone-${row.dirtyDot}`, String(row.dirtyCount)));
            meta.appendChild(el("span", `tree-dirty-dot dot-${row.dirtyDot}`));
            meta.title = `此目录内有 ${row.dirtyCount ?? 1} 处未提交改动`;
            btn.appendChild(meta);
        }
        return btn;
    }
}
