/**
 * 文件树核心视图部件（tree.html 使用）：
 * - 单行 28px 顶栏（筛选框 + 定位当前文件 / 全部折叠 / 更多菜单）；
 * - 24px 固定行高虚拟滚动树、12px 缩进与纯 CSS 垂直缩进参考线、响应式中间截断文件名；
 * - 筛选前快照并在清空筛选后原样恢复展开状态与滚动位置；
 * - 键盘方向键、回车打开与 `/` 聚焦筛选（不主动抢焦点）。
 */
import { clampPopoverLeft, classifyTreeItemIcon } from "../core/files-state.js";
import { formatCount, splitFileNameForEllipsis } from "../core/format.js";
import { folderRevealScrollTop } from "../core/open-follow.js";
import { computeTreeKeyAction } from "../core/tree.js";
import { el, icon, iconButton } from "./icons.js";
import { dismissPopover } from "./page-runtime.js";
import { VirtualList } from "./virtual-list.js";
export const TREE_ROW_HEIGHT = 24;
const INDENT_STEP = 12;
export class FileTreeView {
    rootEl = el("div", "tree-root");
    listEl = el("div", "tree-list");
    filterInput;
    clearBtn;
    filterCountEl = el("span", "filter-badge mono");
    locateBtn;
    moreBtn;
    footEl = el("footer", "tree-foot mono");
    vlist;
    callbacks;
    rows = [];
    activeFilePath = null;
    highlightedPath = null;
    flashedPath = null;
    flashTimer = null;
    filterTimer = null;
    showIgnored = false;
    showHidden = true;
    morePopover = null;
    ctxPopover = null;
    ctxReturnFocus = null;
    onDocPointerDown;
    onDocClick;
    onGlobalKey;
    constructor(callbacks) {
        this.callbacks = callbacks;
        const bar = el("header", "view-bar tree-bar");
        const filterBox = el("div", "filter-box tree-filter-box");
        filterBox.appendChild(icon("search", "ic-xs filter-ic"));
        this.filterInput = document.createElement("input");
        this.filterInput.type = "search";
        this.filterInput.className = "filter-input";
        this.filterInput.placeholder = "筛选文件… (/)";
        this.filterInput.setAttribute("aria-label", "筛选当前已加载的文件与目录");
        this.filterCountEl.hidden = true;
        this.clearBtn = iconButton("x", "清空筛选", () => this.clearFilter(true), "filter-clear");
        this.clearBtn.hidden = true;
        filterBox.append(this.filterInput, this.filterCountEl, this.clearBtn);
        this.filterInput.addEventListener("input", () => {
            const val = this.filterInput.value;
            this.clearBtn.hidden = val.length === 0;
            if (this.filterTimer !== null)
                clearTimeout(this.filterTimer);
            if (val.trim().length === 0) {
                this.filterTimer = null;
                this.callbacks.onFilterClear();
                return;
            }
            this.filterTimer = setTimeout(() => {
                this.filterTimer = null;
                this.callbacks.onFilterChange(this.filterInput.value);
            }, 90);
        });
        this.filterInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") {
                ev.preventDefault();
                if (this.filterInput.value)
                    this.clearFilter(true);
                else
                    this.focusFirstOrSelected();
            }
            else if (ev.key === "ArrowDown") {
                ev.preventDefault();
                this.focusRowAt(0);
            }
        });
        const actions = el("div", "view-bar-actions");
        this.locateBtn = iconButton("locate", "定位当前预览的文件", () => callbacks.onLocateActive());
        this.locateBtn.disabled = true;
        const collapseBtn = iconButton("collapse-all", "全部折叠目录", () => callbacks.onCollapseAll());
        this.moreBtn = iconButton("more", "更多文件树选项", (ev) => {
            ev.stopPropagation();
            if (this.morePopover)
                this.closeMoreMenu();
            else
                this.openMoreMenu();
        });
        actions.append(this.locateBtn, collapseBtn, this.moreBtn);
        bar.append(filterBox, actions);
        this.listEl.setAttribute("role", "tree");
        this.listEl.addEventListener("contextmenu", (ev) => this.handleContextMenu(ev));
        this.listEl.addEventListener("scroll", () => this.closeContextMenu(false, true), { passive: true });
        this.listEl.setAttribute("aria-label", "项目文件树");
        this.listEl.addEventListener("keydown", (ev) => this.handleTreeKeyDown(ev));
        this.listEl.addEventListener("scroll", () => this.callbacks.onScrollChange(this.listEl.scrollTop), { passive: true });
        this.vlist = new VirtualList({
            container: this.listEl,
            rowHeight: TREE_ROW_HEIGHT,
            overscan: 6,
            renderRow: (row) => this.renderRow(row),
            onClick: (row) => {
                if (row.kind === "notice")
                    return;
                if (row.kind === "dir")
                    this.callbacks.onToggleDir(row.path);
                else
                    this.callbacks.onOpenFile(row.path);
            },
        });
        this.rootEl.append(bar, this.listEl, this.footEl);
        this.onDocPointerDown = (ev) => {
            if (this.ctxPopover && !this.ctxPopover.contains(ev.target)) {
                this.closeContextMenu(false);
            }
        };
        this.onDocClick = (ev) => {
            if (this.morePopover && !this.morePopover.contains(ev.target) && ev.target !== this.moreBtn) {
                this.closeMoreMenu();
            }
        };
        this.onGlobalKey = (ev) => {
            if (this.ctxPopover) {
                if (ev.key === "Escape") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    this.closeContextMenu(true);
                    return;
                }
                if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                    ev.preventDefault();
                    const btns = [...this.ctxPopover.querySelectorAll(".menu-item")];
                    if (btns.length === 0)
                        return;
                    const cur = btns.indexOf(document.activeElement);
                    const delta = ev.key === "ArrowDown" ? 1 : -1;
                    const next = cur < 0 ? (delta > 0 ? 0 : btns.length - 1) : (cur + delta + btns.length) % btns.length;
                    btns[next]?.focus();
                    return;
                }
            }
            if (ev.key === "Escape" && this.morePopover) {
                this.closeMoreMenu();
                return;
            }
            if (ev.key === "/" && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
                const tag = document.activeElement?.tagName;
                if (tag === "INPUT" || tag === "TEXTAREA")
                    return;
                ev.preventDefault();
                this.filterInput.focus();
                this.filterInput.select();
            }
        };
        document.addEventListener("pointerdown", this.onDocPointerDown, true);
        document.addEventListener("click", this.onDocClick);
        document.addEventListener("keydown", this.onGlobalKey, true);
    }
    get scrollTop() { return this.listEl.scrollTop; }
    setScrollTop(top) { this.listEl.scrollTop = Math.max(0, top); }
    /** 打开文件夹：按 folderRevealScrollTop 摆到顶上、露出它展开的内容（open-follow.ts） */
    revealFolder(index, childRows) {
        const r = folderRevealScrollTop({
            index, childRows, rowHeight: TREE_ROW_HEIGHT, viewHeight: this.listEl.clientHeight || 400,
            scrollTop: this.listEl.scrollTop, totalRows: this.rows.length,
        });
        this.vlist.scrollToTop(r.scrollTop, r.tailPad);
    }
    mountedRowCount() { return this.vlist.mountedRowCount(); }
    syncSettings(showIgnored, showHidden) {
        this.showIgnored = showIgnored;
        this.showHidden = showHidden;
    }
    setActiveFile(path) {
        this.activeFilePath = path;
        this.highlightedPath = path;
        this.locateBtn.disabled = !path;
        this.patchHighlight();
    }
    setHighlightPath(path) {
        this.highlightedPath = path;
        this.patchHighlight();
    }
    renderRows(rows, meta) {
        this.rows = rows;
        this.vlist.setItems(rows, meta.preserveScroll);
        const nonNotice = rows.filter((r) => r.kind !== "notice").length;
        if (meta.filtering) {
            const label = formatCount(nonNotice, { total: meta.totalVisible });
            this.filterCountEl.textContent = label;
            this.filterCountEl.hidden = false;
            this.footEl.textContent = `匹配 ${label} 项`;
        }
        else {
            this.filterCountEl.hidden = true;
            const countText = `${formatCount(nonNotice)} 项`;
            const changeText = meta.totalChanges > 0 ? ` · ${formatCount(meta.totalChanges)} 处改动` : "";
            this.footEl.textContent = `${countText}${changeText}`;
        }
    }
    scrollToIndex(index) { this.vlist.scrollToIndex(index); }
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
    clearFilter(notify) {
        if (this.filterTimer !== null) {
            clearTimeout(this.filterTimer);
            this.filterTimer = null;
        }
        this.filterInput.value = "";
        this.clearBtn.hidden = true;
        this.filterCountEl.hidden = true;
        if (notify)
            this.callbacks.onFilterClear();
    }
    dispose() {
        if (this.flashTimer !== null)
            clearTimeout(this.flashTimer);
        if (this.filterTimer !== null)
            clearTimeout(this.filterTimer);
        this.closeMoreMenu(true);
        this.closeContextMenu(false, true);
        document.removeEventListener("pointerdown", this.onDocPointerDown, true);
        document.removeEventListener("click", this.onDocClick);
        document.removeEventListener("keydown", this.onGlobalKey, true);
        this.vlist.dispose();
    }
    patchHighlight() {
        this.vlist.patchMounted((node, row) => {
            if (row.kind === "notice")
                return;
            const active = row.path === this.highlightedPath;
            const isCurrentFile = row.path === this.activeFilePath;
            node.classList.toggle("is-selected", active);
            node.classList.toggle("is-active-file", isCurrentFile);
            node.setAttribute("aria-selected", String(active));
        });
    }
    focusRowAt(index) {
        if (index < 0 || index >= this.rows.length)
            return;
        this.vlist.scrollToIndex(index);
        this.vlist.getMountedNode(index)?.focus();
    }
    focusFirstOrSelected() {
        const idx = this.highlightedPath ? this.rows.findIndex((r) => r.path === this.highlightedPath) : 0;
        this.focusRowAt(idx >= 0 ? idx : 0);
    }
    handleTreeKeyDown(ev) {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement.closest("[data-vidx]") : null;
        if (!active || !this.listEl.contains(active))
            return;
        const idx = Number(active.dataset.vidx);
        if (!Number.isInteger(idx))
            return;
        if (ev.key === "ContextMenu" || (ev.key === "F10" && ev.shiftKey)) {
            const row = this.rows[idx];
            if (!row || row.kind === "notice")
                return;
            ev.preventDefault();
            const rect = active.getBoundingClientRect();
            this.openContextMenu(row, rect.left + Math.min(rect.width / 2, 120), rect.bottom, active);
            return;
        }
        const navRows = this.rows.map((r) => ({
            depth: r.depth,
            expandable: r.kind === "dir",
            expanded: r.expanded,
            interactive: r.kind !== "notice",
        }));
        const action = computeTreeKeyAction(navRows, idx, ev.key);
        if (!action)
            return;
        ev.preventDefault();
        const row = this.rows[action.index];
        if (!row || row.kind === "notice")
            return;
        if (action.type === "focus")
            this.focusRowAt(action.index);
        else if (action.type === "expand" || action.type === "collapse")
            this.callbacks.onToggleDir(row.path);
        else if (action.type === "activate") {
            if (row.kind === "dir")
                this.callbacks.onToggleDir(row.path);
            else
                this.callbacks.onOpenFile(row.path);
        }
    }
    handleContextMenu(ev) {
        const target = ev.target instanceof HTMLElement ? ev.target.closest("[data-vidx]") : null;
        if (!target || !this.listEl.contains(target))
            return;
        const idx = Number(target.dataset.vidx);
        if (!Number.isInteger(idx))
            return;
        const row = this.rows[idx];
        if (!row || row.kind === "notice")
            return;
        ev.preventDefault();
        this.openContextMenu(row, ev.clientX, ev.clientY, target);
    }
    openContextMenu(row, x, y, returnFocus) {
        this.closeMoreMenu(true);
        this.closeContextMenu(false, true);
        this.setHighlightPath(row.path);
        const pop = el("div", "menu-popover tree-ctx-menu");
        pop.setAttribute("role", "menu");
        pop.dataset.treeCtxPath = row.path;
        const addItem = (ic, label, actionId, onClick) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "menu-item";
            btn.setAttribute("role", "menuitem");
            btn.dataset.treeAction = actionId;
            btn.append(icon(ic, "ic-xs"), el("span", "menu-item-label", label));
            btn.addEventListener("click", () => {
                this.closeContextMenu(false, true);
                onClick();
            });
            pop.appendChild(btn);
        };
        if (row.kind === "dir") {
            addItem(row.expanded ? "chevron-down" : "chevron-right", row.expanded ? "折叠目录" : "展开目录", "toggle", () => this.callbacks.onToggleDir(row.path));
        }
        else {
            addItem("eye", "在预览中打开", "preview", () => this.callbacks.onOpenFile(row.path));
        }
        if (this.callbacks.onOpenDefault || this.callbacks.onRevealInFinder) {
            pop.appendChild(el("div", "menu-sep"));
            if (this.callbacks.onOpenDefault) {
                addItem("external-link", "用默认应用打开", "open-default", () => this.callbacks.onOpenDefault?.(row.path));
            }
            if (this.callbacks.onRevealInFinder) {
                addItem("folder-open", "在访达中显示", "reveal", () => this.callbacks.onRevealInFinder?.(row.path));
            }
        }
        document.body.appendChild(pop);
        const rect = pop.getBoundingClientRect();
        const width = Math.max(176, Math.round(rect.width));
        const height = Math.max(40, Math.round(rect.height));
        pop.style.left = `${clampPopoverLeft(x, window.innerWidth, width)}px`;
        pop.style.top = `${Math.max(6, Math.min(y, window.innerHeight - height - 6))}px`;
        this.ctxPopover = pop;
        this.ctxReturnFocus = returnFocus;
        pop.querySelector(".menu-item")?.focus();
    }
    closeContextMenu(restoreFocus, immediate = false) {
        const prev = this.ctxPopover;
        const focusBack = this.ctxReturnFocus;
        this.ctxPopover = null;
        this.ctxReturnFocus = null;
        if (prev) {
            if (immediate)
                prev.remove();
            else
                dismissPopover(prev);
        }
        if (restoreFocus && focusBack?.isConnected)
            focusBack.focus();
    }
    openMoreMenu() {
        const pop = el("div", "menu-popover");
        pop.setAttribute("role", "menu");
        const rect = this.moreBtn.getBoundingClientRect();
        pop.style.left = `${clampPopoverLeft(rect.right - 184, window.innerWidth, 184)}px`;
        pop.style.top = `${rect.bottom + 4}px`;
        const addItem = (ic, label, checked, onClick) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "menu-item";
            btn.setAttribute("role", checked === null ? "menuitem" : "menuitemcheckbox");
            if (checked !== null)
                btn.setAttribute("aria-checked", String(checked));
            btn.append(icon(ic, "ic-xs"), el("span", "menu-item-label", label));
            if (checked)
                btn.appendChild(icon("check", "ic-xs menu-item-check"));
            btn.addEventListener("click", () => { this.closeMoreMenu(); onClick(); });
            pop.appendChild(btn);
        };
        addItem("refresh", "刷新目录", null, () => this.callbacks.onRefresh());
        pop.appendChild(el("div", "menu-sep"));
        addItem(this.showIgnored ? "eye" : "eye-off", "显示被 Git 忽略的文件", this.showIgnored, () => this.callbacks.onToggleIgnored());
        addItem("folder", "显示点开头的隐藏文件", this.showHidden, () => this.callbacks.onToggleHidden());
        document.body.appendChild(pop);
        this.morePopover = pop;
    }
    closeMoreMenu(immediate = false) {
        if (!this.morePopover)
            return;
        const pop = this.morePopover;
        this.morePopover = null;
        if (immediate)
            pop.remove();
        else
            dismissPopover(pop);
    }
    renderRow(row) {
        if (row.kind === "notice") {
            const notice = el("div", "tree-row is-notice");
            notice.style.paddingLeft = `${8 + row.depth * INDENT_STEP}px`;
            notice.appendChild(el("span", "tree-name-plain", row.name));
            return notice;
        }
        const sel = row.path === this.highlightedPath;
        const isCurrentFile = row.path === this.activeFilePath;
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
        if (isCurrentFile)
            btn.classList.add("is-active-file");
        if (row.path === this.flashedPath)
            btn.classList.add("is-follow-flash");
        if (row.ignored)
            btn.classList.add("is-ignored");
        if (row.gitTone && !row.ignored)
            btn.classList.add(`tone-${row.gitTone}`);
        btn.style.paddingLeft = `${6 + row.depth * INDENT_STEP}px`;
        btn.title = row.path;
        // 缩进参考线：用单个纯 CSS repeating-linear-gradient 节点表达全部层级，避免深层目录制造多余 DOM
        if (row.depth > 0) {
            const guides = el("span", "tree-guides");
            guides.setAttribute("aria-hidden", "true");
            guides.style.width = `${row.depth * INDENT_STEP}px`;
            btn.appendChild(guides);
        }
        if (row.kind === "dir") {
            const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
            chev.appendChild(icon("chevron-right", "ic-xs"));
            btn.appendChild(chev);
        }
        else {
            btn.appendChild(el("span", "tree-chev-pad"));
        }
        btn.appendChild(icon(classifyTreeItemIcon(row), `ic-sm tree-ic${row.kind === "dir" ? " is-dir" : ""}`));
        // 中间截断文件名：前半段弹性省略、扩展名或尾部固定保留
        const nameWrap = el("span", "tree-name");
        if (row.kind === "dir") {
            nameWrap.appendChild(el("span", "tree-name-head", row.name));
        }
        else {
            const { head, tail } = splitFileNameForEllipsis(row.name);
            nameWrap.appendChild(el("span", "tree-name-head", head));
            if (tail)
                nameWrap.appendChild(el("span", "tree-name-tail", tail));
        }
        btn.appendChild(nameWrap);
        if (row.loading) {
            btn.appendChild(el("span", "tree-loading", "…"));
        }
        else if (row.gitBadge && !row.ignored) {
            btn.appendChild(el("span", `tree-badge mono tone-${row.gitTone ?? "warn"}`, row.gitBadge));
        }
        else if (row.dirtyDot) {
            const meta = el("span", "tree-dirty-meta");
            if (row.dirtyCount && row.dirtyCount > 0) {
                meta.appendChild(el("span", `tree-dirty-count mono tone-${row.dirtyDot}`, formatCount(row.dirtyCount, { cap: 99 })));
            }
            meta.appendChild(el("span", `tree-dirty-dot dot-${row.dirtyDot}`));
            meta.title = `此目录内有 ${row.dirtyCount ?? 1} 处未提交改动`;
            btn.appendChild(meta);
        }
        return btn;
    }
}
