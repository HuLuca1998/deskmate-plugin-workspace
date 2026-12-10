/**
 * GoLand 风格最左竖排工具列与底部非阻塞状态反馈条：
 * - 工具列只放本轮真实可用的动作：展开/收起分支栏、更新、推送…、定位当前分支、全部展开、全部折叠、刷新；
 * - 未授权 gitWrite 或宿主不到 1.10 时不渲染「更新」「推送…」按钮（不留占位灰钮）；
 * - 底部状态反馈条在写操作进行中显示进度，结束后保留至下次操作替换或手动点 × 关闭，不闪现也不堆叠。
 */
import type { GitActionFeedback } from "../core/git-actions.ts";
import { el, icon, iconButton } from "./icons.ts";

export interface GitToolbarCallbacks {
  onToggleRefs: () => void;
  onUpdate: () => void;
  onPush: () => void;
  onLocateCurrent: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onRefresh: () => void;
}

export class GitToolRail {
  readonly rootEl = el("aside", "git-rail");
  private readonly toggleRefsBtn: HTMLButtonElement;
  private readonly updateBtn: HTMLButtonElement;
  private readonly pushBtn: HTMLButtonElement;
  private readonly writeSep = el("div", "rail-sep");

  constructor(callbacks: GitToolbarCallbacks) {
    this.rootEl.setAttribute("aria-label", "Git 工具栏");
    this.toggleRefsBtn = iconButton("panel-left", "收起分支栏", () => callbacks.onToggleRefs(), "rail-btn");
    this.updateBtn = iconButton("download", "更新选中分支（仅快进）", () => callbacks.onUpdate(), "rail-btn");
    this.pushBtn = iconButton("upload", "推送当前或选中的本地分支…（可在确认框选强推）", () => callbacks.onPush(), "rail-btn");
    const locateBtn = iconButton("locate", "定位当前检出分支", () => callbacks.onLocateCurrent(), "rail-btn");
    const expandBtn = iconButton("expand-all", "展开全部分支目录", () => callbacks.onExpandAll(), "rail-btn");
    const collapseBtn = iconButton("collapse-all", "折叠全部分支目录", () => callbacks.onCollapseAll(), "rail-btn");
    const refreshBtn = iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => callbacks.onRefresh(), "rail-btn");

    this.rootEl.append(
      this.toggleRefsBtn,
      this.writeSep,
      this.updateBtn,
      this.pushBtn,
      el("div", "rail-sep"),
      locateBtn,
      expandBtn,
      collapseBtn,
      el("div", "rail-sep"),
      refreshBtn,
    );
  }

  sync(opts: {
    refsCollapsed: boolean;
    canWrite: boolean;
    updateTargetLabel: string | null;
    pushTargetLabel: string | null;
    busy: boolean;
  }): void {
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
  readonly rootEl = el("div", "git-status-bar");
  private readonly iconSlot = el("span", "status-bar-ic");
  private readonly textEl = el("span", "status-bar-text");
  private readonly closeBtn: HTMLButtonElement;

  constructor() {
    this.rootEl.hidden = true;
    this.rootEl.setAttribute("role", "status");
    this.rootEl.setAttribute("aria-live", "polite");
    this.closeBtn = iconButton("x", "关闭提示", () => this.hide(), "status-bar-close");
    this.rootEl.append(this.iconSlot, this.textEl, this.closeBtn);
  }

  showBusy(text: string): void {
    this.rootEl.hidden = false;
    this.rootEl.className = "git-status-bar is-busy";
    this.iconSlot.replaceChildren(el("span", "ref-spinner"));
    this.textEl.textContent = text;
    this.textEl.title = text;
    this.closeBtn.hidden = true;
  }

  showFeedback(fb: GitActionFeedback): void {
    this.rootEl.hidden = false;
    this.rootEl.className = `git-status-bar tone-${fb.tone}`;
    const icName = fb.tone === "ok" ? "check" : fb.tone === "danger" || fb.tone === "warn" ? "alert" : "git-branch";
    this.iconSlot.replaceChildren(icon(icName, "ic-xs"));
    this.textEl.textContent = fb.text;
    this.textEl.title = fb.text;
    this.closeBtn.hidden = false;
  }

  hide(): void {
    this.rootEl.hidden = true;
  }
}
