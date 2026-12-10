import { el, icon, iconButton } from "./icons.js";
export class GitToolRail {
    rootEl = el("aside", "git-rail");
    toggleRefsBtn;
    updateBtn;
    pushBtn;
    writeSep = el("div", "rail-sep");
    constructor(callbacks) {
        this.rootEl.setAttribute("aria-label", "Git 工具栏");
        this.toggleRefsBtn = iconButton("panel-left", "收起分支栏", () => callbacks.onToggleRefs(), "rail-btn");
        this.updateBtn = iconButton("download", "更新选中分支（仅快进）", () => callbacks.onUpdate(), "rail-btn");
        this.pushBtn = iconButton("upload", "推送当前或选中的本地分支…（可在确认框选强推）", () => callbacks.onPush(), "rail-btn");
        const locateBtn = iconButton("locate", "定位当前检出分支", () => callbacks.onLocateCurrent(), "rail-btn");
        const expandBtn = iconButton("expand-all", "展开全部分支目录", () => callbacks.onExpandAll(), "rail-btn");
        const collapseBtn = iconButton("collapse-all", "折叠全部分支目录", () => callbacks.onCollapseAll(), "rail-btn");
        const refreshBtn = iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => callbacks.onRefresh(), "rail-btn");
        this.rootEl.append(this.toggleRefsBtn, this.writeSep, this.updateBtn, this.pushBtn, el("div", "rail-sep"), locateBtn, expandBtn, collapseBtn, el("div", "rail-sep"), refreshBtn);
    }
    sync(opts) {
        this.toggleRefsBtn.classList.toggle("is-on", !opts.refsCollapsed);
        const toggleLabel = opts.refsCollapsed ? "展开分支栏" : "收起分支栏";
        this.toggleRefsBtn.title = toggleLabel;
        this.toggleRefsBtn.setAttribute("aria-label", toggleLabel);
        this.writeSep.hidden = !opts.canWrite;
        this.updateBtn.hidden = !opts.canWrite;
        this.pushBtn.hidden = !opts.canWrite;
        if (opts.canWrite) {
            this.updateBtn.disabled = opts.busy || !opts.updateTargetLabel;
            const uTitle = opts.updateTargetLabel ? `更新 ${opts.updateTargetLabel}（仅快进）` : "请先选中本地分支再更新";
            this.updateBtn.title = uTitle;
            this.updateBtn.setAttribute("aria-label", uTitle);
            this.pushBtn.disabled = opts.busy || !opts.pushTargetLabel;
            const pTitle = opts.pushTargetLabel
                ? `推送 ${opts.pushTargetLabel}…（可在确认框中选强制推送）`
                : "仅单选本地分支时可推送";
            this.pushBtn.title = pTitle;
            this.pushBtn.setAttribute("aria-label", pTitle);
        }
    }
}
export class GitStatusBar {
    rootEl = el("div", "git-status-bar");
    iconSlot = el("span", "status-bar-ic");
    textEl = el("span", "status-bar-text");
    closeBtn;
    constructor() {
        this.rootEl.hidden = true;
        this.rootEl.setAttribute("role", "status");
        this.rootEl.setAttribute("aria-live", "polite");
        this.closeBtn = iconButton("x", "关闭提示", () => this.hide(), "status-bar-close");
        this.rootEl.append(this.iconSlot, this.textEl, this.closeBtn);
    }
    showBusy(text) {
        this.rootEl.hidden = false;
        this.rootEl.className = "git-status-bar is-busy";
        this.iconSlot.replaceChildren(el("span", "ref-spinner"));
        this.textEl.textContent = text;
        this.textEl.title = text;
        this.closeBtn.hidden = true;
    }
    showFeedback(fb) {
        this.rootEl.hidden = false;
        this.rootEl.className = `git-status-bar tone-${fb.tone}`;
        const icName = fb.tone === "ok" ? "check" : fb.tone === "danger" || fb.tone === "warn" ? "alert" : "git-branch";
        this.iconSlot.replaceChildren(icon(icName, "ic-xs"));
        this.textEl.textContent = fb.text;
        this.textEl.title = fb.text;
        this.closeBtn.hidden = false;
    }
    hide() {
        this.rootEl.hidden = true;
    }
}
