/**
 * Git 引用树组件（git.html 左栏 / 窄屏「分支」标签使用）：
 * - 基于 ref-tree.ts（复用 tree.ts 的路径树与单孩子合并）渲染 24px 固定行高虚拟树；
 * - 顶层四节可折叠（本地分支 / 远程分支 / 工作树 / Stash），带真实计数与筛选 `M / N`；
 * - 展开/折叠状态按项目持久化到 ctx.data，筛选结束后原样恢复展开态与滚动位置；
 * - 支持方向键导航、回车收展与「全部折叠」。
 */
import { formatCount, formatRelativeTime, shortOid } from "../core/format.js";
import { defaultExpandedRefIds, flattenRefTree, SECTION_IDS, toggleRefNode, } from "../core/ref-tree.js";
import { computeTreeKeyAction } from "../core/tree.js";
import { el, icon, iconButton } from "./icons.js";
import { VirtualList } from "./virtual-list.js";
export const REF_ROW_HEIGHT = 24;
const REF_INDENT_STEP = 12;
export class GitRefTreeView {
    rootEl = el("div", "ref-tree-root");
    listEl = el("div", "ref-tree-list");
    filterInput;
    clearBtn;
    countEl = el("span", "filter-badge mono");
    vlist;
    callbacks;
    refs = [];
    worktrees = [];
    stashes = [];
    isSubdir = false;
    refsError;
    wtError;
    stashError;
    viewingRowId = null;
    canBrowseRefs = false;
    expanded = new Set();
    hasInitExpanded = false;
    filterQuery = "";
    filterTimer = null;
    preFilterSnap = null;
    rows = [];
    constructor(callbacks) {
        this.callbacks = callbacks;
        const head = el("div", "col-head ref-head");
        const filterBox = el("div", "filter-box ref-filter-box");
        filterBox.appendChild(icon("search", "ic-xs filter-ic"));
        this.filterInput = document.createElement("input");
        this.filterInput.type = "search";
        this.filterInput.className = "filter-input";
        this.filterInput.placeholder = "筛选分支 / Stash…";
        this.filterInput.setAttribute("aria-label", "筛选分支、工作树与 Stash");
        this.countEl.hidden = true;
        this.clearBtn = iconButton("x", "清空分支筛选", () => this.clearFilter(), "filter-clear");
        this.clearBtn.hidden = true;
        filterBox.append(this.filterInput, this.countEl, this.clearBtn);
        const collapseBtn = iconButton("collapse-all", "折叠全部分支目录", () => {
            this.expanded.clear();
            this.rebuild(false);
            this.callbacks.onExpandedChange([]);
        });
        head.append(filterBox, collapseBtn);
        this.filterInput.addEventListener("input", () => {
            const val = this.filterInput.value;
            this.clearBtn.hidden = val.length === 0;
            if (this.filterTimer !== null)
                clearTimeout(this.filterTimer);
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
            }
            else if (ev.key === "ArrowDown") {
                ev.preventDefault();
                this.focusRowAt(0);
            }
            else if (ev.key === "Enter" && this.canBrowseRefs) {
                const firstLeaf = this.rows.find((r) => r.kind === "branch" || r.kind === "worktree" || r.kind === "stash");
                if (firstLeaf) {
                    ev.preventDefault();
                    this.activateRow(firstLeaf);
                }
            }
        });
        this.listEl.setAttribute("role", "tree");
        this.listEl.setAttribute("aria-label", "Git 分支、工作树与 Stash 树");
        this.listEl.addEventListener("keydown", (ev) => this.handleKeyDown(ev));
        this.listEl.addEventListener("scroll", () => {
            if (!this.filterQuery)
                this.callbacks.onScrollChange(this.listEl.scrollTop);
        }, { passive: true });
        this.vlist = new VirtualList({
            container: this.listEl,
            rowHeight: REF_ROW_HEIGHT,
            overscan: 6,
            renderRow: (row) => this.renderRow(row),
            onClick: (row) => this.activateRow(row),
        });
        this.rootEl.append(head, this.listEl);
    }
    get scrollTop() { return this.listEl.scrollTop; }
    setScrollTop(top) { this.listEl.scrollTop = Math.max(0, top); }
    totalRowCount() { return this.rows.length; }
    mountedRowCount() { return this.vlist.mountedRowCount(); }
    /** 从 ctx.data 注入按项目记忆的展开状态；若首次访问则按当前分支自动展开。 */
    setSavedExpanded(ids) {
        if (ids) {
            this.expanded = new Set(ids);
            this.hasInitExpanded = true;
        }
        else {
            this.hasInitExpanded = false;
        }
    }
    setFilter(query) {
        this.filterInput.value = query;
        this.clearBtn.hidden = query.length === 0;
        if (query.trim()) {
            if (!this.preFilterSnap)
                this.preFilterSnap = { expanded: new Set(this.expanded), scrollTop: this.listEl.scrollTop };
            this.filterQuery = query;
            this.rebuild(false);
        }
        else {
            this.restoreAfterFilter();
        }
    }
    collapseAll() {
        this.expanded.clear();
        this.rebuild(false);
        this.callbacks.onExpandedChange([]);
    }
    expandAllSections() {
        this.expanded.add(SECTION_IDS.local);
        this.expanded.add(SECTION_IDS.remote);
        this.expanded.add(SECTION_IDS.worktrees);
        this.expanded.add(SECTION_IDS.stashes);
        this.rebuild(true);
        this.callbacks.onExpandedChange([...this.expanded]);
    }
    update(opts) {
        this.isSubdir = opts.isSubdir;
        this.refs = opts.refs;
        this.worktrees = opts.worktrees;
        this.stashes = opts.stashes;
        this.viewingRowId = opts.viewingRowId ?? null;
        this.canBrowseRefs = Boolean(opts.canBrowseRefs);
        this.refsError = opts.refsError;
        this.wtError = opts.wtError;
        this.stashError = opts.stashError;
        if (!this.hasInitExpanded && opts.refs.length > 0) {
            this.expanded = defaultExpandedRefIds(opts.refs);
            this.hasInitExpanded = true;
        }
        this.rebuild(opts.preserveScroll ?? true);
    }
    dispose() {
        if (this.filterTimer !== null)
            clearTimeout(this.filterTimer);
        this.vlist.dispose();
    }
    clearFilter() {
        if (this.filterTimer !== null) {
            clearTimeout(this.filterTimer);
            this.filterTimer = null;
        }
        this.filterInput.value = "";
        this.clearBtn.hidden = true;
        this.restoreAfterFilter();
    }
    restoreAfterFilter() {
        this.filterQuery = "";
        const snap = this.preFilterSnap;
        this.preFilterSnap = null;
        if (snap)
            this.expanded = new Set(snap.expanded);
        this.expandAncestorsForViewing();
        this.rebuild(false);
        const viewIdx = this.viewingRowId ? this.rows.findIndex((r) => r.id === this.viewingRowId) : -1;
        if (viewIdx >= 0)
            this.vlist.scrollToIndex(viewIdx);
        else if (snap)
            this.listEl.scrollTop = snap.scrollTop;
    }
    /** 展开正在查看项的沿途分组与目录并滚入视口，避免切分支或清空筛选后在树里找不到高亮项。 */
    revealViewing() {
        if (!this.viewingRowId || this.filterQuery.trim())
            return;
        const changed = this.expandAncestorsForViewing();
        if (changed) {
            this.rebuild(true);
            this.callbacks.onExpandedChange([...this.expanded].slice(0, 400));
        }
        const idx = this.rows.findIndex((r) => r.id === this.viewingRowId);
        if (idx >= 0)
            this.vlist.scrollToIndex(idx);
    }
    expandAncestorsForViewing() {
        const id = this.viewingRowId;
        if (!id)
            return false;
        let changed = false;
        const add = (k) => { if (!this.expanded.has(k)) {
            this.expanded.add(k);
            changed = true;
        } };
        if (id.startsWith("local:ref:") || id.startsWith("remote:ref:")) {
            const section = id.startsWith("remote:ref:") ? "remote" : "local";
            add(SECTION_IDS[section]);
            const fullName = id.slice(section.length + 5);
            const parts = fullName.split("/");
            let acc = "";
            for (let i = 0; i < parts.length - 1; i++) {
                acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
                add(`${section}:${acc}`);
            }
        }
        else if (id.startsWith("wt:")) {
            add(SECTION_IDS.worktrees);
        }
        else if (id.startsWith("stash:")) {
            add(SECTION_IDS.stashes);
        }
        return changed;
    }
    rebuild(preserveScroll) {
        if (this.isSubdir) {
            this.rows = [{ kind: "notice", id: "subdir-note", label: "子目录项目不展示整仓分支与工作树", depth: 0 }];
            this.countEl.hidden = true;
            this.vlist.setItems(this.rows, false);
            return;
        }
        const flat = flattenRefTree({
            refs: this.refs,
            worktrees: this.worktrees,
            stashes: this.stashes,
            expanded: this.expanded,
            viewingRowId: this.viewingRowId,
            filter: this.filterQuery,
            ...(this.refsError ? { refsError: this.refsError } : {}),
            ...(this.wtError ? { wtError: this.wtError } : {}),
            ...(this.stashError ? { stashError: this.stashError } : {}),
        });
        this.rows = flat.rows.length > 0
            ? flat.rows
            : [{ kind: "notice", id: "no-match", label: flat.filtering ? "没有匹配的分支或记录" : "暂无引用数据", depth: 0 }];
        if (flat.filtering) {
            this.countEl.textContent = formatCount(flat.matchedItems, { total: flat.totalItems });
            this.countEl.hidden = false;
        }
        else {
            this.countEl.hidden = true;
        }
        this.vlist.setItems(this.rows, preserveScroll);
    }
    activateRow(row) {
        if (row.kind === "branch") {
            if (this.canBrowseRefs)
                this.callbacks.onSelectBranch(row.ref);
            return;
        }
        if (row.kind === "worktree") {
            if (this.canBrowseRefs)
                this.callbacks.onSelectWorktree(row.worktree);
            return;
        }
        if (row.kind === "stash") {
            if (this.canBrowseRefs)
                this.callbacks.onSelectStash(row.stash);
            return;
        }
        if (row.kind !== "section" && row.kind !== "folder")
            return;
        if (this.filterQuery.trim())
            return;
        toggleRefNode(this.expanded, row);
        this.rebuild(true);
        this.callbacks.onExpandedChange([...this.expanded].slice(0, 400));
    }
    focusRowAt(index) {
        if (index < 0 || index >= this.rows.length)
            return;
        this.vlist.scrollToIndex(index);
        this.vlist.getMountedNode(index)?.focus();
    }
    handleKeyDown(ev) {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement.closest("[data-vidx]") : null;
        if (!active || !this.listEl.contains(active))
            return;
        const idx = Number(active.dataset.vidx);
        if (!Number.isInteger(idx))
            return;
        const navRows = this.rows.map((r) => ({
            depth: r.depth,
            expandable: r.kind === "section" || r.kind === "folder",
            expanded: r.kind === "section" || r.kind === "folder" ? r.expanded : false,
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
        else
            this.activateRow(row);
    }
    renderRow(row) {
        if (row.kind === "notice") {
            const n = el("div", `ref-row is-notice${row.tone ? ` tone-${row.tone}` : ""}`);
            n.style.paddingLeft = `${8 + row.depth * REF_INDENT_STEP}px`;
            n.appendChild(el("span", "ref-label", row.label));
            return n;
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.setAttribute("role", "treeitem");
        btn.setAttribute("aria-level", String(row.depth + 1));
        if (row.kind === "section") {
            btn.className = `ref-row is-section${row.expanded ? " is-open" : ""}`;
            btn.setAttribute("aria-expanded", String(row.expanded));
            const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
            chev.appendChild(icon("chevron-right", "ic-xs"));
            const secIcon = row.section === "local" ? "git-branch" : row.section === "remote" ? "cloud" : row.section === "worktrees" ? "layers" : "archive";
            const countText = row.matchedCount !== undefined ? formatCount(row.matchedCount, { total: row.count }) : formatCount(row.count);
            btn.append(chev, icon(secIcon, "ic-xs ref-ic"), el("span", "ref-sec-title", row.label), el("span", "ref-count mono", countText));
            return btn;
        }
        if (row.kind === "folder") {
            const folderCls = [
                "ref-row is-folder",
                row.hasCurrent && !row.expanded ? "has-current" : "",
                row.hasViewing && !row.expanded ? "has-viewing" : "",
            ].filter(Boolean).join(" ");
            btn.className = folderCls;
            btn.setAttribute("aria-expanded", String(row.expanded));
            btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
            btn.title = `${row.fullPath}（共 ${row.leafCount} 个分支）`;
            const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
            chev.appendChild(icon("chevron-right", "ic-xs"));
            btn.append(chev, icon(row.expanded ? "folder-open" : "folder", "ic-xs ref-ic is-dir"), el("span", "ref-label mono", row.label));
            if (!row.expanded)
                btn.appendChild(el("span", "ref-count mono", formatCount(row.leafCount)));
            return btn;
        }
        if (row.kind === "branch") {
            const cls = [
                "ref-row is-branch",
                row.ref.current ? "is-current" : "",
                row.viewing ? "is-viewing" : "",
            ].filter(Boolean).join(" ");
            btn.className = cls;
            if (row.viewing)
                btn.setAttribute("aria-current", "true");
            btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
            const baseTitle = `${row.fullName} (${shortOid(row.ref.oid)})${row.ref.upstream ? ` → ${row.ref.upstream}` : ""}`;
            btn.title = this.canBrowseRefs ? `${baseTitle} · 点击只读查看提交历史` : baseTitle;
            btn.append(el("span", `ref-dot${row.ref.current ? " is-checked-out" : ""}`), el("span", "ref-label mono", row.label));
            if (row.ref.current)
                btn.appendChild(el("span", "ref-tag tone-ok", "当前"));
            if (row.ref.gone)
                btn.appendChild(el("span", "ref-tag tone-danger", "已删"));
            else if (row.abLabel)
                btn.appendChild(el("span", "ref-ab mono", row.abLabel));
            return btn;
        }
        if (row.kind === "worktree") {
            const cls = [
                "ref-row is-worktree",
                row.worktree.current ? "is-current" : "",
                row.viewing ? "is-viewing" : "",
            ].filter(Boolean).join(" ");
            btn.className = cls;
            if (row.viewing)
                btn.setAttribute("aria-current", "true");
            btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
            btn.title = this.canBrowseRefs ? `${row.label} · ${row.subLabel} · 点击查看工作树历史` : `${row.label} · ${row.subLabel}`;
            btn.append(el("span", `ref-dot${row.worktree.current ? " is-checked-out" : ""}`), el("span", "ref-label mono", row.label), el("span", "ref-sub-inline mono", row.subLabel));
            if (row.worktree.current)
                btn.appendChild(el("span", "ref-tag tone-ok", "当前"));
            else if (row.flags.length)
                btn.appendChild(el("span", "ref-tag tone-warn", row.flags[0]));
            return btn;
        }
        // Stash 行
        btn.className = `ref-row is-stash${row.viewing ? " is-viewing" : ""}`;
        if (row.viewing)
            btn.setAttribute("aria-current", "true");
        btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
        btn.title = this.canBrowseRefs ? `${row.label} · ${row.subLabel} · 点击查看暂存改动文件` : `${row.label} · ${row.subLabel}`;
        btn.append(el("span", "ref-stash-id mono", row.label), el("span", "ref-label", row.subLabel), el("span", "ref-sub-inline", formatRelativeTime(row.stash.time)));
        return btn;
    }
}
