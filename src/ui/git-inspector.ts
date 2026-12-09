/**
 * Git 视图右栏详情检查器（宽屏三栏常驻；中/窄屏点提交时滑入展示）：
 * - 选中提交时：展示提交主题、完整哈希、作者、时间、可点击跳转的父提交及变更文件区（诚实说明 SDK 1.9 尚未开放提交级文件列表）；
 * - 未选提交且在「改动」页时：展示当前分支、上游同步状态（↓N ↑M）与改动分组摘要，避免宽屏三栏空置。
 */
import { formatCount, formatRelativeTime, shortOid } from "../core/format.ts";
import type { BranchSummary, ClassifiedGitStatus } from "../core/git-status.ts";
import { describeUpstream } from "../core/git-view.ts";
import type { WorkspaceCommit, WorkspaceRepo } from "../sdk/deskmate.ts";
import { el, icon, iconButton } from "./icons.ts";
import { buildStateView } from "./page-runtime.ts";

export interface GitInspectorCallbacks {
  onCloseOverlay: () => void;
  onRefresh: () => void;
  onJumpCommit: (oid: string) => void;
}

export class GitInspectorView {
  readonly rootEl = el("section", "git-col git-col-inspector");
  private readonly backBtn: HTMLButtonElement;
  private readonly headInfoEl = el("div", "inspector-head-info");
  private readonly refreshBtn: HTMLButtonElement;
  private readonly bodyEl = el("div", "inspector-body");
  private readonly callbacks: GitInspectorCallbacks;

  constructor(callbacks: GitInspectorCallbacks) {
    this.callbacks = callbacks;
    this.rootEl.setAttribute("aria-label", "提交详情与分支摘要");

    const head = el("div", "col-head inspector-head");
    this.backBtn = iconButton("arrow-left", "返回列表", () => callbacks.onCloseOverlay(), "inspector-back-btn");
    this.backBtn.hidden = true;
    this.refreshBtn = iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => callbacks.onRefresh());
    head.append(this.backBtn, this.headInfoEl, this.refreshBtn);

    this.rootEl.append(head, this.bodyEl);
  }

  setOverlayMode(isOverlay: boolean, open: boolean): void {
    this.rootEl.classList.toggle("is-overlay", isOverlay);
    this.rootEl.classList.toggle("is-open", isOverlay && open);
    this.rootEl.inert = isOverlay && !open;
    this.backBtn.hidden = !isOverlay;
  }

  renderSummary(branch: BranchSummary, repo: WorkspaceRepo | null, classified: ClassifiedGitStatus): void {
    this.renderBranchHeader(branch, repo);

    const wrap = el("div", "summary-wrap");
    const up = describeUpstream(branch);
    const upCard = el("div", `upstream-card${up.diverged ? " is-diverged" : ""}`);
    const upHead = el("div", "upstream-card-head");
    const upName = el("span", "upstream-card-name mono");
    upName.append(icon("cloud", "ic-xs"), el("span", "", branch.upstream ?? "无上游分支"));
    upHead.appendChild(upName);
    if (branch.upstream && (branch.behind > 0 || branch.ahead > 0)) {
      upHead.appendChild(el("span", `ab-pill mono${up.diverged ? " is-diverged" : ""}`, `↓${branch.behind} ↑${branch.ahead}`));
    }
    upCard.append(upHead, el("div", `upstream-card-hint${up.diverged ? " tone-warn" : ""}`, up.hint));
    wrap.appendChild(upCard);

    const stats = el("div", "summary-stats");
    const buckets: [string, number, string][] = [
      ["冲突", classified.unmerged.length, "danger"],
      ["已暂存", classified.staged.length, "ok"],
      ["未暂存", classified.unstaged.length, "warn"],
      ["未跟踪", classified.untracked.length, "neutral"],
    ];
    for (const [label, count, tone] of buckets) {
      if (label === "冲突" && count === 0) continue;
      const chip = el("div", `summary-chip tone-${tone}`);
      chip.append(el("span", "summary-chip-label", label), el("span", "summary-chip-val mono", formatCount(count)));
      stats.appendChild(chip);
    }
    wrap.appendChild(stats);

    const tip = el("p", "summary-tip");
    tip.textContent = classified.totalChanges > 0
      ? "点击中栏改动文件，直接在右侧「预览」视图查看行内 Diff。"
      : "切换到「历史」选中提交，可在此查看提交详情。";
    wrap.appendChild(tip);

    this.bodyEl.replaceChildren(wrap);
  }

  renderCommit(commit: WorkspaceCommit, branch: BranchSummary, repo: WorkspaceRepo | null): void {
    this.headInfoEl.replaceChildren(
      icon("git-commit", "ic-xs"),
      el("span", "inspector-title mono", shortOid(commit.oid)),
      el("span", "inspector-sub", formatRelativeTime(commit.time)),
    );
    if (repo?.subdir) this.headInfoEl.appendChild(el("span", "subdir-pill", "子目录"));

    const card = el("div", "commit-detail is-swap");
    card.appendChild(el("h3", "commit-detail-subject", commit.subject || "(无提交说明)"));

    const meta = el("dl", "commit-detail-grid");
    const addRow = (k: string, node: HTMLElement | string, cls = "") => {
      meta.appendChild(el("dt", "", k));
      const dd = el("dd", cls);
      if (typeof node === "string") dd.textContent = node;
      else dd.appendChild(node);
      meta.appendChild(dd);
    };
    addRow("哈希", commit.oid, "mono is-oid");
    addRow("作者", `${commit.author} <${commit.email}>`);
    addRow("时间", new Date(commit.time * 1000).toLocaleString());

    const parentsWrap = el("span", "commit-parents");
    if (commit.parents.length === 0) {
      parentsWrap.textContent = "初始提交";
    } else {
      for (const p of commit.parents) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "parent-oid-btn mono";
        b.textContent = shortOid(p);
        b.title = `跳转到父提交 ${p}`;
        b.addEventListener("click", () => this.callbacks.onJumpCommit(p));
        parentsWrap.appendChild(b);
      }
    }
    addRow("父提交", parentsWrap);
    card.appendChild(meta);

    // 变更文件区：诚实反映 SDK 1.9 边界（尚无按提交列文件的接口），不造假数据
    const filesBox = el("div", "commit-files-box");
    const filesHead = el("div", "commit-files-head");
    filesHead.append(el("span", "commit-files-title", "变更文件"), el("span", "commit-files-note", "接口待扩展"));
    const filesDesc = el(
      "p",
      "commit-files-desc",
      `当前宿主接口 1.9 尚未提供按提交读取文件列表的能力（${branch.label}）；待宿主开放 git.commitFiles 后将在此列出并支持一键在预览视图打开。`,
    );
    filesBox.append(filesHead, filesDesc);
    card.appendChild(filesBox);

    this.bodyEl.replaceChildren(card);
  }

  renderCommitMissing(oid: string, isSubdir: boolean, branch: BranchSummary, repo: WorkspaceRepo | null): void {
    this.renderBranchHeader(branch, repo);
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "git-commit",
      tone: "warn",
      title: isSubdir ? "子目录项目无法查看整仓提交" : "当前分支历史中未找到该提交",
      desc: isSubdir
        ? "项目位于 Git 仓库子目录中，按边界不读取整仓提交历史。"
        : "该提交可能位于其他分支、更早的历史中或已被清理。",
      meta: oid,
    }));
  }

  private renderBranchHeader(branch: BranchSummary, repo: WorkspaceRepo | null): void {
    this.headInfoEl.replaceChildren();
    const pill = el("span", "branch-pill mono");
    pill.title = branch.oid ? `HEAD ${branch.oid}` : "当前分支";
    pill.append(icon("git-branch", "ic-xs"), el("span", "", branch.label));
    this.headInfoEl.appendChild(pill);

    if (branch.upstream && (branch.behind > 0 || branch.ahead > 0)) {
      const ab = el("span", "ab-pill mono is-diverged", `↓${branch.behind} ↑${branch.ahead}`);
      ab.title = `上游 ${branch.upstream}：落后 ${branch.behind}，领先 ${branch.ahead}`;
      this.headInfoEl.appendChild(ab);
    }
    if (repo?.subdir) {
      const sub = el("span", "subdir-pill", "子目录");
      sub.title = "当前项目位于 Git 仓库子目录中，仅展示此目录的状态与 Diff";
      this.headInfoEl.appendChild(sub);
    }
  }
}
