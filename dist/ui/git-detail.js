import { formatRelativeTime, shortOid } from "../core/format.js";
import { sectionLabel } from "../core/git-view.js";
import { el, icon, iconButton } from "./icons.js";
import { buildStateView } from "./project-bar.js";
import { VirtualList } from "./virtual-list.js";
export const DIFF_ROW_HEIGHT = 22;
/** 单行 Diff DOM 渲染器（Git 页与文件页「Git 改动」视图共用）。 */
export function renderDiffRowEl(row) {
    const node = el("div", `diff-row is-${row.kind}`);
    if (row.kind === "hunk" || row.kind === "meta") {
        node.appendChild(el("span", "diff-hunk-text mono", row.text));
        return node;
    }
    const oldLn = el("span", "diff-ln mono", row.oldLine !== null ? String(row.oldLine) : "");
    const newLn = el("span", "diff-ln mono", row.newLine !== null ? String(row.newLine) : "");
    const sign = el("span", "diff-sign mono", row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ");
    const code = el("span", "diff-code mono");
    if (row.spans?.length) {
        for (const sp of row.spans) {
            code.appendChild(sp.changed ? el("span", row.kind === "del" ? "d-hi-del" : "d-hi-add", sp.text) : document.createTextNode(sp.text));
        }
    }
    else {
        code.textContent = row.text || " ";
    }
    node.append(oldLn, newLn, sign, code);
    return node;
}
/** Git 详情滑入抽屉：宽屏覆盖对侧栏（保留源列表连续点选），窄屏全宽覆盖。 */
export class GitDetailView {
    rootEl;
    titleEl;
    metaEl;
    openFileBtn;
    bannerEl;
    bodyEl;
    diffVList = null;
    diffScrollEl = null;
    currentFilePath = null;
    constructor(onClose, onOpenInFiles) {
        this.rootEl = el("section", "git-detail-drawer");
        this.rootEl.setAttribute("aria-label", "改动详情与行内 Diff");
        this.rootEl.inert = true;
        const head = el("div", "diff-head");
        const closeBtn = iconButton("x", "关闭详情面板", onClose);
        this.titleEl = el("div", "diff-title mono");
        this.metaEl = el("div", "diff-meta");
        this.openFileBtn = iconButton("file-code", "在文件页中打开此文件", () => {
            if (this.currentFilePath)
                onOpenInFiles?.(this.currentFilePath);
        });
        this.openFileBtn.hidden = true;
        head.append(closeBtn, this.titleEl, this.metaEl, this.openFileBtn);
        this.bannerEl = el("div", "warn-strip");
        this.bannerEl.hidden = true;
        this.bodyEl = el("div", "diff-body");
        this.rootEl.append(head, this.bannerEl, this.bodyEl);
    }
    setOpen(open, side = "right") {
        this.rootEl.classList.toggle("is-open", open);
        this.rootEl.classList.toggle("is-left", side === "left");
        this.rootEl.inert = !open;
    }
    dispose() { this.disposeDiffVList(); }
    disposeDiffVList() { this.diffVList?.dispose(); this.diffVList = null; this.diffScrollEl = null; }
    showTargetHeader(target) {
        this.currentFilePath = target.path;
        this.openFileBtn.hidden = false;
        this.titleEl.textContent = target.origPath ? `${target.origPath} → ${target.path}` : target.path;
        this.titleEl.title = this.titleEl.textContent;
        this.metaEl.replaceChildren(el("span", "diff-pill", sectionLabel(target.section)));
        this.bannerEl.hidden = true;
    }
    renderNoChanges(filePath) {
        this.disposeDiffVList();
        this.currentFilePath = filePath;
        this.openFileBtn.hidden = false;
        this.bannerEl.hidden = true;
        this.titleEl.textContent = this.titleEl.title = filePath;
        this.metaEl.replaceChildren();
        this.bodyEl.replaceChildren(buildStateView({
            iconName: "git-diff", tone: "neutral", title: "这个文件现在没有未提交的改动",
            desc: "工作区与暂存区均未检测到该文件的差异。", meta: filePath,
        }));
    }
    renderCommitMissing(oid, isSubdir) {
        this.disposeDiffVList();
        this.currentFilePath = null;
        this.openFileBtn.hidden = true;
        this.bannerEl.hidden = true;
        this.titleEl.textContent = `提交 ${shortOid(oid)}`;
        this.metaEl.replaceChildren();
        this.bodyEl.replaceChildren(buildStateView({
            iconName: "git-commit", tone: "warn",
            title: isSubdir ? "子目录项目无法查看整仓提交" : "在当前分支历史中未找到该提交",
            desc: isSubdir ? "当前项目位于 Git 仓库子目录中，按安全边界不读取整仓提交历史。" : "该提交可能位于其他分支、过早历史或已被清理。",
            meta: oid,
        }));
    }
    renderDiffError(target, message) {
        this.disposeDiffVList();
        this.currentFilePath = target.path;
        this.openFileBtn.hidden = false;
        this.bodyEl.replaceChildren(buildStateView({ iconName: "alert", tone: "danger", title: "无法获取 Diff", desc: message, meta: target.path }));
    }
    renderDiff(target, parsed, truncated, preserveScroll = false) {
        if (!target || !parsed) {
            this.disposeDiffVList();
            this.currentFilePath = null;
            this.openFileBtn.hidden = true;
            this.bannerEl.hidden = true;
            return;
        }
        this.currentFilePath = target.path;
        this.openFileBtn.hidden = false;
        this.titleEl.textContent = target.origPath ? `${target.origPath} → ${target.path}` : target.path;
        this.titleEl.title = this.titleEl.textContent;
        this.metaEl.replaceChildren(el("span", "diff-pill", sectionLabel(target.section)), el("span", "stat-add mono", `+${parsed.additions}`), el("span", "stat-del mono", `−${parsed.deletions}`));
        this.bannerEl.hidden = !truncated;
        if (truncated)
            this.bannerEl.replaceChildren(icon("alert", "ic-xs"), el("span", "", "补丁体积超出上限，已截断展示前段内容。"));
        if (parsed.binary || parsed.empty) {
            this.disposeDiffVList();
            this.bodyEl.replaceChildren(buildStateView(parsed.binary
                ? { iconName: "file", title: "二进制文件改动", desc: "二进制文件不展示文本行内差异。", meta: target.path }
                : { iconName: "git-diff", title: "无文本差异内容", desc: "可能是文件权限变化、纯重命名或空文件。", meta: target.path }));
            return;
        }
        if (!this.diffScrollEl || !this.diffVList) {
            this.disposeDiffVList();
            const scroller = el("div", "diff-scroll");
            this.bodyEl.replaceChildren(scroller);
            this.diffScrollEl = scroller;
            this.diffVList = new VirtualList({
                container: scroller, rowHeight: DIFF_ROW_HEIGHT, overscan: 8, renderRow: renderDiffRowEl,
            });
        }
        this.diffVList.setItems(parsed.rows, preserveScroll);
    }
    renderCommit(commit) {
        this.disposeDiffVList();
        this.currentFilePath = null;
        this.openFileBtn.hidden = true;
        this.bannerEl.hidden = true;
        this.titleEl.textContent = `提交 ${shortOid(commit.oid)}`;
        this.metaEl.replaceChildren(el("span", "diff-pill", "只读"));
        const card = el("div", "commit-detail is-swap");
        card.appendChild(el("h3", "commit-detail-subject", commit.subject || "(无提交说明)"));
        const grid = el("dl", "commit-detail-grid");
        const add = (k, v, mono = false) => grid.append(el("dt", "", k), el("dd", mono ? "mono" : "", v));
        add("完整哈希", commit.oid, true);
        add("作者", `${commit.author} <${commit.email}>`);
        add("提交时间", `${new Date(commit.time * 1000).toLocaleString()}（${formatRelativeTime(commit.time)}）`);
        add("父提交", commit.parents.length > 0 ? commit.parents.map(shortOid).join(" · ") : "初始提交", true);
        card.appendChild(grid);
        this.bodyEl.replaceChildren(card);
    }
}
