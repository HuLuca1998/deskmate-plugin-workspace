/**
 * 文件树核心视图部件（tree.html 使用）：
 * - 单行 28px 顶栏（筛选框 + 定位当前文件 / 全部折叠 / 更多菜单）；
 * - 24px 固定行高虚拟滚动树、12px 缩进与纯 CSS 垂直缩进参考线、响应式中间截断文件名；
 * - 筛选前快照并在清空筛选后原样恢复展开状态与滚动位置；
 * - 键盘方向键、回车打开与 `/` 聚焦筛选（不主动抢焦点）。
 */
import { classifyTreeItemIcon } from "../core/files-state.js";
import { formatCount, splitFileNameForEllipsis } from "../core/format.js";
import { gitBadgeLabel } from "../core/git-status.js";
import { folderRevealScrollTop } from "../core/open-follow.js";
import { computeTreeKeyActionAt } from "../core/tree.js";
import { FloatingContextMenu } from "./context-menu.js";
import { el, icon, iconButton } from "./icons.js";
import { focusedRowIndex } from "./list-keys.js";
import { VirtualList } from "./virtual-list.js";
const TREE_ROW_HEIGHT = 24;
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
    /** 一句短提示（打不开之类），几秒后自己收起；读屏软件会念 */
    noticeEl = el("div", "tree-notice");
    noticeTimer = null;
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
    /** 右键菜单和「更多」菜单共用一个浮层容器：键盘、夹在视口里、关掉后焦点还回去都由它管 */
    ctxMenu = new FloatingContextMenu();
    onGlobalKey;
    constructor(callbacks) {
        this.callbacks = callbacks;
        const bar = el("header", "view-bar tree-bar");
        const filterBox = el("div", "filter-box tree-filter-box");
        filterBox.appendChild(icon("search", "ic-xs filter-ic"));
        this.filterInput = document.createElement("input");
        this.filterInput.type = "search";
        this.filterInput.className = "filter-input";
        this.filterInput.placeholder = "按名字找文件… (/)";
        this.filterInput.setAttribute("aria-label", "按名字在整个项目里找文件");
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
                this.focusRowAt(this.rows.findIndex((r) => r.kind !== "notice"));
            }
            else if (ev.key === "Enter" && this.filterInput.value.trim()) {
                // 回车打开第一个找到的文件（分支树的筛选框也是回车打开第一个）
                const first = this.rows.find((r) => r.kind !== "notice" && r.kind !== "dir");
                if (first) {
                    ev.preventDefault();
                    this.callbacks.onOpenFile(first.path);
                }
            }
        });
        const actions = el("div", "view-bar-actions");
        this.locateBtn = iconButton("locate", "定位当前预览的文件", () => callbacks.onLocateActive());
        this.locateBtn.disabled = true;
        const collapseBtn = iconButton("collapse-all", "全部折叠目录", () => callbacks.onCollapseAll());
        this.moreBtn = iconButton("more", "更多文件树选项", () => {
            if (this.ctxMenu.openedBy(this.moreBtn))
                this.ctxMenu.close(true);
            else
                this.openMoreMenu();
        });
        this.moreBtn.setAttribute("aria-haspopup", "menu");
        this.moreBtn.setAttribute("aria-expanded", "false");
        actions.append(this.locateBtn, collapseBtn, this.moreBtn);
        bar.append(filterBox, actions);
        this.listEl.setAttribute("role", "tree");
        this.listEl.setAttribute("aria-label", "项目文件树");
        this.listEl.addEventListener("contextmenu", (ev) => this.handleContextMenu(ev));
        this.listEl.addEventListener("keydown", (ev) => this.handleTreeKeyDown(ev));
        this.listEl.addEventListener("scroll", () => {
            if (this.ctxMenu.isOpen)
                this.ctxMenu.close(false, true);
            this.callbacks.onScrollChange(this.listEl.scrollTop);
        }, { passive: true });
        this.vlist = new VirtualList({
            container: this.listEl,
            rowHeight: TREE_ROW_HEIGHT,
            overscan: 6,
            renderRow: (row) => this.renderRow(row),
            keyOf: (row) => `${row.kind}:${row.path}`,
            roving: true,
            onClick: (row) => {
                if (row.kind === "notice")
                    return;
                if (row.kind === "dir")
                    this.callbacks.onToggleDir(row.path);
                else
                    this.callbacks.onOpenFile(row.path);
            },
        });
        this.noticeEl.setAttribute("role", "status");
        this.noticeEl.setAttribute("aria-live", "polite");
        this.rootEl.append(bar, this.listEl, this.footEl, this.noticeEl);
        this.onGlobalKey = (ev) => {
            if (this.ctxMenu.isOpen)
                return;
            if (ev.key === "/" && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
                const tag = document.activeElement?.tagName;
                if (tag === "INPUT" || tag === "TEXTAREA")
                    return;
                ev.preventDefault();
                this.filterInput.focus();
                this.filterInput.select();
            }
        };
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
        if (meta.foundTotal !== undefined) {
            const more = meta.foundTotal > nonNotice;
            this.filterCountEl.textContent = more ? `${formatCount(nonNotice)}+` : formatCount(nonNotice);
            this.filterCountEl.hidden = false;
            this.footEl.textContent = more ? `找到 ${meta.foundTotal.toLocaleString()} 个，显示前 ${nonNotice} 个` : `找到 ${nonNotice} 个文件`;
        }
        else if (meta.filtering) {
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
    /** 筛选框里现在的字（设置变了要重找一遍时用） */
    get filterText() { return this.filterInput.value; }
    /** 在文件树底部浮一句短提示，4 秒后收起；再来一句就换掉 */
    showNotice(text) {
        if (this.noticeTimer !== null)
            clearTimeout(this.noticeTimer);
        this.noticeEl.textContent = text;
        this.noticeEl.classList.add("is-shown");
        this.noticeTimer = setTimeout(() => {
            this.noticeTimer = null;
            this.noticeEl.classList.remove("is-shown");
        }, 4000);
    }
    flashPath(relPath) {
        if (this.flashTimer !== null) {
            clearTimeout(this.flashTimer);
            this.flashTimer = null;
        }
        this.flashedPath = relPath;
        this.vlist.patchMounted((node, row) => node.classList.toggle("is-follow-flash", row.path === relPath));
        // 系统开了「减少动态效果」时那层底色不会自己淡出：照样到点撤掉（多留一会儿，够看见），不然一直挂在那一行上
        const reduced = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
        this.flashTimer = setTimeout(() => {
            this.flashTimer = null;
            this.flashedPath = null;
            this.vlist.patchMounted((node) => node.classList.remove("is-follow-flash"));
        }, reduced ? 1500 : 620);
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
        if (this.noticeTimer !== null)
            clearTimeout(this.noticeTimer);
        this.ctxMenu.dispose();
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
        this.vlist.focusIndex(index);
    }
    focusFirstOrSelected() {
        const idx = this.highlightedPath ? this.rows.findIndex((r) => r.path === this.highlightedPath) : 0;
        this.focusRowAt(idx >= 0 ? idx : 0);
    }
    handleTreeKeyDown(ev) {
        const idx = focusedRowIndex(this.listEl);
        if (idx < 0)
            return;
        if (ev.key === "ContextMenu" || (ev.key === "F10" && ev.shiftKey)) {
            const row = this.rows[idx];
            const active = this.vlist.getMountedNode(idx);
            if (!row || row.kind === "notice" || !active)
                return;
            ev.preventDefault();
            const rect = active.getBoundingClientRect();
            this.openContextMenu(row, rect.left + Math.min(rect.width / 2, 120), rect.bottom, active);
            return;
        }
        if (ev.metaKey || ev.ctrlKey || ev.altKey)
            return;
        // 按下标取行：不为每次按键把几万行各建一个对象
        const action = computeTreeKeyActionAt(this.rows.length, (i) => {
            const r = this.rows[i];
            return r ? { depth: r.depth, expandable: r.kind === "dir", expanded: r.expanded, interactive: r.kind !== "notice" } : undefined;
        }, idx, ev.key, Math.max(1, Math.floor(this.listEl.clientHeight / TREE_ROW_HEIGHT) - 1));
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
                this.ctxMenu.close(true, true);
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
        if (this.callbacks.onAddToChat && this.callbacks.addToChatAvailable?.() === true) {
            addItem("at-sign", "加到对话", "add-to-chat", () => this.callbacks.onAddToChat?.(row.path));
        }
        const systemOpen = this.callbacks.systemOpenAvailable?.() === true;
        if (systemOpen && (this.callbacks.onOpenDefault || this.callbacks.onRevealInFinder)) {
            pop.appendChild(el("div", "menu-sep"));
            if (this.callbacks.onOpenDefault) {
                addItem("external-link", "用默认应用打开", "open-default", () => this.callbacks.onOpenDefault?.(row.path));
            }
            if (this.callbacks.onRevealInFinder) {
                addItem("folder-open", "在访达中显示", "reveal", () => this.callbacks.onRevealInFinder?.(row.path));
            }
        }
        this.ctxMenu.open(pop, { x, y, minWidth: 176, returnFocusEl: returnFocus });
    }
    openMoreMenu() {
        const pop = el("div", "menu-popover");
        pop.setAttribute("role", "menu");
        const rect = this.moreBtn.getBoundingClientRect();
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
            btn.addEventListener("click", () => { this.ctxMenu.close(true); onClick(); });
            pop.appendChild(btn);
        };
        addItem("refresh", "刷新目录", null, () => this.callbacks.onRefresh());
        pop.appendChild(el("div", "menu-sep"));
        addItem(this.showIgnored ? "eye" : "eye-off", "显示被 Git 忽略的文件", this.showIgnored, () => this.callbacks.onToggleIgnored());
        addItem("folder", "显示点开头的隐藏文件", this.showHidden, () => this.callbacks.onToggleHidden());
        // 以前这个菜单是自己挂的：打开后焦点不进来、没有方向键，只用键盘的人够不着里面的三项
        this.ctxMenu.open(pop, { x: rect.right - 184, y: rect.bottom + 4, minWidth: 184, trigger: this.moreBtn });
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
        if (row.detail)
            nameWrap.appendChild(el("span", "tree-name-detail mono", row.detail));
        if (row.loading) {
            btn.appendChild(el("span", "tree-loading", "…"));
        }
        else if (row.gitBadge && !row.ignored) {
            const badge = el("span", `tree-badge mono tone-${row.gitTone ?? "warn"}`, row.gitBadge);
            // 只有一个字母：悬停和读屏要说得出是什么状态
            const label = gitBadgeLabel(row.gitBadge);
            badge.title = label;
            badge.setAttribute("aria-label", label);
            btn.appendChild(badge);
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
