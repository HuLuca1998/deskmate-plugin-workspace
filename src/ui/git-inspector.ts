/**
 * Git 视图右栏详情检查器（宽屏三栏常驻；中/窄屏点提交或 Stash 时滑入展示）：
 * - 选中提交 / Stash 时：上方（极矮宽屏时左侧）展示元信息，下方（右侧）用虚拟列表展示真实变更文件；
 * - 1200×160 极矮三栏下自动切换为左右双栏，确保元信息与变更文件均清晰可读不挤压；
 * - 未选提交且在「改动」页时：展示当前分支、上游同步状态（↓N ↑M）与改动分组摘要。
 */
import { classifyCommitKind, type CommitKind } from "../core/branch-history.ts";
import { formatCount, formatRelativeTime, shortOid } from "../core/format.ts";
import type { BranchSummary, ClassifiedGitStatus } from "../core/git-status.ts";
import { describeUpstream } from "../core/git-view.ts";
import type {
  WorkspaceCommit,
  WorkspaceNumstat,
  WorkspaceRepo,
  WorkspaceStash,
  WorkspaceWorktree,
} from "../sdk/deskmate.ts";
import { CommitFilesView, type CommitFilesState } from "./git-commit-files.ts";
import { el, icon, iconButton } from "./icons.ts";
import { buildStateView } from "./page-runtime.ts";

export interface GitInspectorCallbacks {
  onCloseOverlay: () => void;
  onRefresh: () => void;
  onJumpCommit: (oid: string) => void;
  onOpenCommitFile: (oid: string, file: WorkspaceNumstat) => void;
  onRetryCommitFiles: (oid: string) => void;
}

export class GitInspectorView {
  readonly rootEl = el("section", "git-col git-col-inspector");
  private readonly backBtn: HTMLButtonElement;
  private readonly headInfoEl = el("div", "inspector-head-info");
  private readonly refreshBtn: HTMLButtonElement;
  private readonly bodyEl = el("div", "inspector-body");
  private readonly filesView: CommitFilesView;
  private readonly callbacks: GitInspectorCallbacks;

  private renderedKey: string | null = null;
  private activeDetailOid: string | null = null;
  private activeDetailKind: CommitKind | "stash" = "normal";

  constructor(callbacks: GitInspectorCallbacks) {
    this.callbacks = callbacks;
    this.rootEl.setAttribute("aria-label", "提交详情与分支摘要");

    const head = el("div", "col-head inspector-head");
    this.backBtn = iconButton("arrow-left", "返回列表", () => callbacks.onCloseOverlay(), "inspector-back-btn");
    this.backBtn.hidden = true;
    this.refreshBtn = iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => callbacks.onRefresh());
    head.append(this.backBtn, this.headInfoEl, this.refreshBtn);

    this.filesView = new CommitFilesView({
      onOpenFile: (file) => {
        if (!this.activeDetailOid) return;
        this.filesView.setActivePath(file.path);
        this.callbacks.onOpenCommitFile(this.activeDetailOid, file);
      },
      onRetry: () => {
        if (this.activeDetailOid) this.callbacks.onRetryCommitFiles(this.activeDetailOid);
      },
    });

    this.rootEl.append(head, this.bodyEl);
  }

  getMetrics(): { totalFiles: number; mountedFiles: number } {
    return this.filesView.getMetrics();
  }

  setOverlayMode(isOverlay: boolean, open: boolean): void {
    this.rootEl.classList.toggle("is-overlay", isOverlay);
    this.rootEl.classList.toggle("is-open", isOverlay && open);
    this.rootEl.inert = isOverlay && !open;
    this.backBtn.hidden = !isOverlay;
  }

  dispose(): void {
    this.filesView.dispose();
  }

  /** 仅原地刷新当前提交/Stash 的变更文件区，不重绘元信息以免丢失选区或重播动画。 */
  updateFiles(oid: string, state: CommitFilesState, activePath?: string | null): void {
    if (this.activeDetailOid !== oid) return;
    this.filesView.render({
      state,
      commitKind: this.activeDetailKind,
      ...(activePath !== undefined ? { activePath } : {}),
      preserveScroll: false,
    });
  }

  renderSummary(branch: BranchSummary, repo: WorkspaceRepo | null, classified: ClassifiedGitStatus): void {
    this.renderedKey = null;
    this.activeDetailOid = null;
    this.bodyEl.classList.remove("is-detail-mode");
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
      : "点左侧分支或切换到「历史」选中提交，可在此查看变更文件。";
    wrap.appendChild(tip);

    this.bodyEl.replaceChildren(wrap);
  }

  renderCommit(
    commit: WorkspaceCommit,
    repo: WorkspaceRepo | null,
    filesState: CommitFilesState,
    activeFilePath: string | null = null,
  ): void {
    const kind = classifyCommitKind(commit);
    const key = `commit:${commit.oid}`;
    this.activeDetailOid = commit.oid;
    this.activeDetailKind = kind;
    this.bodyEl.classList.add("is-detail-mode");

    if (this.renderedKey !== key) {
      this.renderedKey = key;
      const headNodes: (HTMLElement | SVGSVGElement)[] = [
        icon(kind === "merge" ? "git-merge" : "git-commit", "ic-xs"),
        el("span", "inspector-title mono", shortOid(commit.oid)),
        el("span", "inspector-sub", formatRelativeTime(commit.time)),
      ];
      if (kind === "merge") headNodes.push(el("span", "detail-kind-pill tone-warn", "合并"));
      else if (kind === "initial") headNodes.push(el("span", "detail-kind-pill is-accent", "初始"));
      if (repo?.subdir) headNodes.push(el("span", "subdir-pill", "子目录"));
      this.headInfoEl.replaceChildren(...headNodes);
      this.headInfoEl.title = `${commit.oid} · ${commit.author} <${commit.email}>`;

      const card = el("div", "commit-detail is-swap");
      const metaPane = el("div", "commit-meta-pane");
      const subjectEl = el("h3", "commit-detail-subject", commit.subject || "(无提交说明)");
      subjectEl.title = commit.subject || "(无提交说明)";
      metaPane.appendChild(subjectEl);

      const meta = el("dl", "commit-detail-grid");
      const addRow = (k: string, node: HTMLElement | string, cls = "") => {
        meta.appendChild(el("dt", "", k));
        const dd = el("dd", cls);
        if (typeof node === "string") dd.textContent = node;
        else dd.appendChild(node);
        meta.appendChild(dd);
      };
      addRow("哈希", commit.oid, "mono is-oid");
      addRow("作者", commit.email ? `${commit.author} <${commit.email}>` : commit.author);
      addRow("时间", new Date(commit.time * 1000).toLocaleString());

      const parentsWrap = el("span", "commit-parents");
      if (commit.parents.length === 0) {
        parentsWrap.textContent = "初始提交（无父提交）";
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
      metaPane.appendChild(meta);

      card.append(metaPane, this.filesView.rootEl);
      this.bodyEl.replaceChildren(card);
    }

    this.filesView.render({ state: filesState, commitKind: kind, activePath: activeFilePath, preserveScroll: false });
  }

  renderStash(
    stash: WorkspaceStash,
    filesState: CommitFilesState,
    activeFilePath: string | null = null,
  ): void {
    const key = `stash:${stash.ref}:${stash.oid}`;
    this.activeDetailOid = stash.oid;
    this.activeDetailKind = "stash";
    this.bodyEl.classList.add("is-detail-mode");

    if (this.renderedKey !== key) {
      this.renderedKey = key;
      this.headInfoEl.replaceChildren(
        icon("archive", "ic-xs"),
        el("span", "inspector-title mono", stash.ref),
        el("span", "inspector-sub", formatRelativeTime(stash.time)),
      );
      this.headInfoEl.title = `${stash.ref} (${stash.oid})`;

      const card = el("div", "commit-detail is-swap");
      const metaPane = el("div", "commit-meta-pane");
      const subjectEl = el("h3", "commit-detail-subject", stash.subject || stash.ref);
      subjectEl.title = stash.subject || stash.ref;
      metaPane.appendChild(subjectEl);

      const meta = el("dl", "commit-detail-grid");
      meta.append(
        el("dt", "", "引用"), el("dd", "mono", stash.ref),
        el("dt", "", "哈希"), el("dd", "mono is-oid", stash.oid),
        el("dt", "", "时间"), el("dd", "", new Date(stash.time * 1000).toLocaleString()),
      );
      metaPane.appendChild(meta);
      card.append(metaPane, this.filesView.rootEl);
      this.bodyEl.replaceChildren(card);
    }

    this.filesView.render({ state: filesState, commitKind: "stash", activePath: activeFilePath, preserveScroll: false });
  }

  renderWorktreeUnavailable(wt: WorkspaceWorktree, branch: BranchSummary, repo: WorkspaceRepo | null): void {
    this.renderedKey = null;
    this.activeDetailOid = null;
    this.bodyEl.classList.remove("is-detail-mode");
    this.renderBranchHeader(branch, repo);
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "layers",
      tone: "warn",
      title: `工作树 ${wt.name} 暂无可查看的历史`,
      desc: wt.bare
        ? "这是一个裸仓库工作树，没有关联检出分支或 HEAD 提交。"
        : "该工作树没有关联分支或有效提交号，无法读取提交历史。",
    }));
  }

  renderCommitMissing(oid: string, isSubdir: boolean, branch: BranchSummary, repo: WorkspaceRepo | null): void {
    this.renderedKey = null;
    this.activeDetailOid = null;
    this.bodyEl.classList.remove("is-detail-mode");
    this.renderBranchHeader(branch, repo);
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "git-commit",
      tone: "warn",
      title: isSubdir ? "子目录项目无法查看整仓提交" : "未在当前历史中找到该提交",
      desc: isSubdir
        ? "项目位于 Git 仓库子目录中，按边界不读取整仓提交历史。"
        : "该提交可能位于其他分支、更早的历史中或已被清理。",
      meta: oid,
    }));
  }

  private renderBranchHeader(branch: BranchSummary, repo: WorkspaceRepo | null): void {
    this.headInfoEl.replaceChildren();
    this.headInfoEl.title = branch.oid ? `HEAD ${branch.oid}` : "当前分支";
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
