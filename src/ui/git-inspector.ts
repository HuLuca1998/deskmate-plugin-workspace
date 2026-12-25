/**
 * GoLand 风格右栏详情检查器（右上文件目录树 + 可拖上下分隔缝 + 右下提交说明）：
 * - 右上：单选提交/Stash 显示目录树，多选提交显示所选提交说明列表，选中「未提交的改动」显示工作区改动列表；
 * - 右下：等宽提交说明 + 提交号、作者、时间、父提交；带折叠/展开按钮，200–260px 矮高度可自由拖动或折叠；
 * - 窄屏/中屏下作为抽屉覆盖层滑入展示。
 */
import { classifyCommitKind, type CommitKind } from "../core/branch-history.ts";
import { normalizeCommitBody, planCommitBranchesView } from "../core/commit-detail.ts";
import { formatCount, formatRelativeTime, shortOid } from "../core/format.ts";
import {
  clampNumber, DETAIL_SPLIT_MAX, DETAIL_SPLIT_MIN, formatCommitTimestamp,
} from "../core/git-layout.ts";
import type { BranchSummary, ClassifiedGitStatus } from "../core/git-status.ts";
import { describeUpstream, type SelectedDiffTarget } from "../core/git-view.ts";
import type {
  WorkspaceCommit, WorkspaceNumstat, WorkspaceRepo, WorkspaceStash,
} from "../sdk/deskmate.ts";
import { ChangesListView } from "./git-changes-history.ts";
import { CommitFilesView, type CommitFilesState } from "./git-commit-files.ts";
import type { CommitDetailState } from "./git-data-store.ts";
import { el, icon, iconButton } from "./icons.ts";
import { buildStateView } from "./page-runtime.ts";

interface GitInspectorCallbacks {
  onCloseOverlay: () => void;
  onJumpCommit: (oid: string) => void;
  onSelectBranch: (branchName: string) => void;
  onOpenCommitFile: (oid: string, file: WorkspaceNumstat) => void;
  onRetryCommitFiles: (oid: string) => void;
  onRetryCommitDetail: (oid: string) => void;
  onSelectChangeDiff: (target: SelectedDiffTarget) => void;
  onChangesScroll: (top: number) => void;
  onSplitChange: (ratio: number) => void;
  onToggleDetailCollapsed: (collapsed: boolean) => void;
}

export class GitInspectorView {
  readonly rootEl = el("section", "git-col git-col-inspector");
  private readonly overlayBar = el("div", "col-head inspector-overlay-bar");
  private readonly overlayTitle = el("span", "inspector-title mono");
  private readonly splitContainer = el("div", "inspector-split");
  private readonly topPane = el("div", "inspector-top");
  private readonly vSplitter = el("div", "v-splitter");
  private readonly bottomPane = el("div", "inspector-bottom");
  private readonly detailBar = el("div", "detail-bar");
  private readonly detailBarInfo = el("div", "detail-bar-info");
  private readonly collapseBtn: HTMLButtonElement;
  private readonly detailBody = el("div", "detail-body");

  private readonly filesView: CommitFilesView;
  private readonly changesView: ChangesListView;
  private readonly callbacks: GitInspectorCallbacks;

  private splitRatio = 0.58;
  private detailCollapsed = false;
  private renderedDetailKey: string | null = null;
  private activeDetailOid: string | null = null;
  private activeDetailKind: CommitKind | "stash" = "normal";
  private commitBodySlot: HTMLElement | null = null;
  private commitBranchesSlot: HTMLElement | null = null;
  private branchesExpanded = false;
  private lastDetailState: CommitDetailState = { status: "unsupported" };

  constructor(callbacks: GitInspectorCallbacks) {
    this.callbacks = callbacks;
    this.rootEl.setAttribute("aria-label", "变更文件树与提交说明");

    const backBtn = iconButton("arrow-left", "返回提交列表", () => callbacks.onCloseOverlay(), "inspector-back-btn");
    this.overlayBar.append(backBtn, this.overlayTitle);
    this.overlayBar.hidden = true;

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

    this.changesView = new ChangesListView(
      (target) => callbacks.onSelectChangeDiff(target),
      (top) => callbacks.onChangesScroll(top),
    );
    this.changesView.rootEl.hidden = true;
    this.topPane.append(this.filesView.rootEl, this.changesView.rootEl);

    this.vSplitter.setAttribute("role", "separator");
    this.vSplitter.setAttribute("aria-orientation", "horizontal");
    this.vSplitter.title = "拖动调整文件树与提交说明高度比例";
    this.bindVerticalDrag();

    this.collapseBtn = iconButton("chevron-down", "收起或展开提交说明", () => {
      this.detailCollapsed = !this.detailCollapsed;
      this.applySplit();
      this.callbacks.onToggleDetailCollapsed(this.detailCollapsed);
    }, "detail-toggle-btn");
    this.detailBar.append(this.detailBarInfo, this.collapseBtn);
    this.bottomPane.append(this.detailBar, this.detailBody);

    this.splitContainer.append(this.topPane, this.vSplitter, this.bottomPane);
    this.rootEl.append(this.overlayBar, this.splitContainer);
    this.applySplit();
  }

  get changesScrollTop(): number { return this.changesView.scrollTop; }
  setChangesScrollTop(top: number): void { this.changesView.setScrollTop(top); }
  setSelectedChangeDiff(target: SelectedDiffTarget | null): void { this.changesView.setSelected(target); }
  getMetrics(): { totalFiles: number; mountedFiles: number } { return this.filesView.getMetrics(); }
  expandAllFiles(): void { this.filesView.expandAllDirs(); }
  collapseAllFiles(): void { this.filesView.collapseAllDirs(); }

  setLayout(splitRatio: number, detailCollapsed: boolean): void {
    this.splitRatio = clampNumber(splitRatio, DETAIL_SPLIT_MIN, DETAIL_SPLIT_MAX);
    this.detailCollapsed = detailCollapsed;
    this.applySplit();
  }

  setOverlayMode(isOverlay: boolean, open: boolean): void {
    this.rootEl.classList.toggle("is-overlay", isOverlay);
    this.rootEl.classList.toggle("is-open", isOverlay && open);
    this.rootEl.inert = isOverlay && !open;
    this.overlayBar.hidden = !isOverlay;
  }

  dispose(): void {
    this.filesView.dispose();
    this.changesView.dispose();
  }

  updateFiles(oid: string, state: CommitFilesState, activePath?: string | null): void {
    if (this.activeDetailOid !== oid) return;
    this.filesView.render({
      ownerKey: oid,
      state,
      commitKind: this.activeDetailKind,
      ...(activePath !== undefined ? { activePath } : {}),
    });
  }

  updateCommitDetail(oid: string, state: CommitDetailState): void {
    if (this.activeDetailOid !== oid || this.activeDetailKind === "stash") return;
    this.applyCommitDetail(state);
  }

  renderUncommitted(
    branch: BranchSummary,
    repo: WorkspaceRepo | null,
    classified: ClassifiedGitStatus,
    selectedDiff: SelectedDiffTarget | null,
    preserveScroll = true,
  ): void {
    this.renderedDetailKey = null;
    this.activeDetailOid = null;
    this.overlayTitle.textContent = `未提交的改动 (${formatCount(classified.totalChanges)})`;
    this.filesView.rootEl.hidden = true;
    this.changesView.rootEl.hidden = false;
    this.changesView.update(classified, selectedDiff, preserveScroll);

    this.detailBarInfo.replaceChildren(
      icon("git-branch", "ic-xs"),
      el("span", "detail-bar-title mono", branch.label),
      ...(repo?.subdir ? [el("span", "subdir-pill", "子目录")] : []),
    );

    const wrap = el("div", "summary-wrap");
    const up = describeUpstream(branch);
    const upCard = el("div", `upstream-card${up.diverged ? " is-diverged" : ""}`);
    const upHead = el("div", "upstream-card-head");
    const upName = el("span", "upstream-card-name mono");
    upName.append(icon("cloud", "ic-xs"), el("span", "", branch.upstream ?? "无上游分支"));
    upHead.appendChild(upName);
    if (branch.upstream && (branch.behind > 0 || branch.ahead > 0)) {
      upHead.appendChild(el("span", `ab-pill mono${up.diverged ? " is-diverged" : ""}`, `↙${branch.behind} ↗${branch.ahead}`));
    }
    upCard.append(upHead, el("div", `upstream-card-hint${up.diverged ? " tone-warn" : ""}`, up.hint));
    wrap.appendChild(upCard);
    this.detailBody.replaceChildren(wrap);
  }

  renderMultiCommits(commits: readonly WorkspaceCommit[]): void {
    this.renderedDetailKey = null;
    this.activeDetailOid = null;
    this.overlayTitle.textContent = `已选中 ${formatCount(commits.length)} 个提交`;
    this.changesView.rootEl.hidden = true;
    this.filesView.rootEl.hidden = false;
    this.filesView.renderMultiCommits(commits);

    this.detailBarInfo.replaceChildren(
      icon("git-commit", "ic-xs"),
      el("span", "detail-bar-title", `多选摘要 · ${formatCount(commits.length)} 个提交`),
    );
    const authors = [...new Set(commits.map((c) => c.author))];
    const newest = commits[0];
    const oldest = commits[commits.length - 1];
    const info = el("div", "multi-detail-summary");
    info.append(
      el("p", "commit-files-desc", `作者：${authors.slice(0, 4).join("、")}${authors.length > 4 ? ` 等 ${authors.length} 人` : ""}`),
      ...(newest && oldest
        ? [el("p", "commit-files-desc mono", `${formatCommitTimestamp(oldest.time)} ~ ${formatCommitTimestamp(newest.time)}`)]
        : []),
    );
    this.detailBody.replaceChildren(info);
  }

  renderCommit(
    commit: WorkspaceCommit,
    repo: WorkspaceRepo | null,
    filesState: CommitFilesState,
    detailState: CommitDetailState,
    activeFilePath: string | null = null,
  ): void {
    const kind = classifyCommitKind(commit);
    const key = `commit:${commit.oid}`;
    this.activeDetailOid = commit.oid;
    this.activeDetailKind = kind;
    this.overlayTitle.textContent = `${shortOid(commit.oid)} · ${commit.author}`;
    this.changesView.rootEl.hidden = true;
    this.filesView.rootEl.hidden = false;

    if (this.renderedDetailKey !== key) {
      this.renderedDetailKey = key;
      this.branchesExpanded = false;
      const barNodes: (HTMLElement | SVGSVGElement)[] = [
        icon(kind === "merge" ? "git-merge" : "git-commit", "ic-xs"),
        el("span", "detail-bar-title mono", shortOid(commit.oid)),
        el("span", "detail-bar-sub", formatRelativeTime(commit.time)),
      ];
      if (kind === "merge") barNodes.push(el("span", "detail-kind-pill tone-warn", "合并"));
      else if (kind === "initial") barNodes.push(el("span", "detail-kind-pill is-accent", "初始"));
      if (repo?.subdir) barNodes.push(el("span", "subdir-pill", "子目录"));
      this.detailBarInfo.replaceChildren(...barNodes);

      const box = el("div", "commit-msg-box is-swap");
      box.appendChild(el("pre", "commit-msg-subject mono", commit.subject || "(无提交说明)"));
      this.commitBodySlot = Object.assign(el("div", "commit-body-slot"), { hidden: true });
      box.appendChild(this.commitBodySlot);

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
      addRow("时间", `${formatCommitTimestamp(commit.time)}（${formatRelativeTime(commit.time)}）`);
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
      box.appendChild(meta);

      this.commitBranchesSlot = Object.assign(el("div", "commit-branches-box"), { hidden: true });
      box.appendChild(this.commitBranchesSlot);
      this.detailBody.replaceChildren(box);
      this.detailBody.scrollTop = 0;
    }

    this.applyCommitDetail(detailState);
    // 滚动位置由文件树自己定：还是这次提交就留在原处（以前每次重画都回顶——别的视图广播一次 git status 就来一遍）
    this.filesView.render({
      ownerKey: commit.oid,
      state: filesState,
      commitKind: kind,
      activePath: activeFilePath,
    });
  }

  private applyCommitDetail(state: CommitDetailState): void {
    this.lastDetailState = state;
    if (!this.commitBodySlot || !this.commitBranchesSlot) return;

    if (state.status === "unsupported") {
      this.commitBodySlot.hidden = true;
      this.commitBodySlot.replaceChildren();
      this.commitBranchesSlot.hidden = true;
      this.commitBranchesSlot.replaceChildren();
      return;
    }
    if (state.status === "loading") {
      this.commitBodySlot.hidden = true;
      this.commitBodySlot.replaceChildren();
      this.commitBranchesSlot.hidden = false;
      this.commitBranchesSlot.replaceChildren(el("span", "commit-branches-meta", "正在读取提交正文与所属分支…"));
      return;
    }
    if (state.status === "error") {
      this.commitBodySlot.hidden = true;
      this.commitBodySlot.replaceChildren();
      this.commitBranchesSlot.hidden = false;
      const retry = iconButton("refresh", "重试读取提交详情", () => {
        if (this.activeDetailOid) this.callbacks.onRetryCommitDetail(this.activeDetailOid);
      }, "cfile-tool-btn");
      this.commitBranchesSlot.replaceChildren(el("span", "commit-branches-meta tone-danger", state.message), retry);
      return;
    }

    const bodyText = normalizeCommitBody(state.detail.body);
    if (bodyText || state.detail.truncated) {
      const nodes: HTMLElement[] = [];
      if (bodyText) nodes.push(el("pre", "commit-msg-body mono", bodyText));
      if (state.detail.truncated) {
        nodes.push(el("div", "commit-body-truncated", "正文超过上限已截断，未显示完整内容"));
      }
      this.commitBodySlot.replaceChildren(...nodes);
      this.commitBodySlot.hidden = false;
    } else {
      this.commitBodySlot.hidden = true;
      this.commitBodySlot.replaceChildren();
    }

    const plan = planCommitBranchesView({
      branches: state.detail.branches,
      branchesTotal: state.detail.branchesTotal,
      expanded: this.branchesExpanded,
    });
    const branchNodes: (HTMLElement | Text)[] = [el("span", "commit-branches-head", plan.headerText)];
    plan.shown.forEach((name, idx) => {
      if (idx > 0) branchNodes.push(document.createTextNode(", "));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "commit-branch-link mono";
      btn.textContent = name;
      btn.title = `在分支树中定位 ${name} 并查看它的提交历史`;
      btn.addEventListener("click", () => this.callbacks.onSelectBranch(name));
      branchNodes.push(btn);
    });
    if (plan.canExpand) {
      branchNodes.push(document.createTextNode("… "));
      const more = Object.assign(el("button", "commit-branches-toggle", "全部显示"), { type: "button" });
      more.addEventListener("click", () => { this.branchesExpanded = true; this.applyCommitDetail(this.lastDetailState); });
      branchNodes.push(more);
    } else if (plan.canCollapse) {
      branchNodes.push(document.createTextNode(" "));
      const less = Object.assign(el("button", "commit-branches-toggle", "收起"), { type: "button" });
      less.addEventListener("click", () => { this.branchesExpanded = false; this.applyCommitDetail(this.lastDetailState); });
      branchNodes.push(less);
    }
    if (plan.overflowNote) {
      branchNodes.push(el("span", "commit-branches-overflow", `（${plan.overflowNote}）`));
    }
    this.commitBranchesSlot.replaceChildren(...branchNodes);
    this.commitBranchesSlot.hidden = false;
  }

  renderStash(stash: WorkspaceStash, filesState: CommitFilesState, activeFilePath: string | null = null): void {
    const key = `stash:${stash.ref}:${stash.oid}`;
    this.activeDetailOid = stash.oid;
    this.activeDetailKind = "stash";
    this.overlayTitle.textContent = stash.ref;
    this.changesView.rootEl.hidden = true;
    this.filesView.rootEl.hidden = false;

    if (this.renderedDetailKey !== key) {
      this.renderedDetailKey = key;
      this.detailBarInfo.replaceChildren(
        icon("archive", "ic-xs"),
        el("span", "detail-bar-title mono", stash.ref),
        el("span", "detail-bar-sub", formatRelativeTime(stash.time)),
      );
      const box = el("div", "commit-msg-box is-swap");
      box.appendChild(el("pre", "commit-msg-subject mono", stash.subject || stash.ref));
      const meta = el("dl", "commit-detail-grid");
      meta.append(
        el("dt", "", "引用"), el("dd", "mono", stash.ref),
        el("dt", "", "哈希"), el("dd", "mono is-oid", stash.oid),
        el("dt", "", "时间"), el("dd", "", formatCommitTimestamp(stash.time)),
      );
      box.appendChild(meta);
      this.detailBody.replaceChildren(box);
    }

    this.filesView.render({
      ownerKey: stash.oid,
      state: filesState,
      commitKind: "stash",
      activePath: activeFilePath,
    });
  }

  /** 一句说明占满右栏（找不到那次提交、工作树没有历史）：上半边不留上一次提交的文件树 */
  renderNotice(title: string, desc: string, meta?: string): void {
    this.renderedDetailKey = null;
    this.activeDetailOid = null;
    this.overlayTitle.textContent = title;
    this.changesView.rootEl.hidden = true;
    this.filesView.rootEl.hidden = false;
    this.filesView.renderBlank("没有可以列出来的变更文件。");
    this.detailBarInfo.replaceChildren(el("span", "detail-bar-title", title));
    this.detailBody.replaceChildren(buildStateView({
      iconName: "git-commit", tone: "warn", title, desc, ...(meta ? { meta } : {}),
    }));
  }

  private applySplit(): void {
    this.bottomPane.classList.toggle("is-collapsed", this.detailCollapsed);
    this.vSplitter.hidden = this.detailCollapsed;
    if (this.detailCollapsed) {
      this.topPane.style.flex = "1 1 auto";
      this.bottomPane.style.flex = "0 0 24px";
    } else {
      const topPct = Math.round(this.splitRatio * 100);
      this.topPane.style.flex = `1 1 ${topPct}%`;
      this.bottomPane.style.flex = `1 1 ${100 - topPct}%`;
    }
    // 拖分隔缝时每一帧都会到这里：图标和说明只在收起 / 展开变了的时候换
    const state = this.detailCollapsed ? "collapsed" : "open";
    if (this.collapseBtn.dataset.state === state) return;
    this.collapseBtn.dataset.state = state;
    this.collapseBtn.replaceChildren(icon(this.detailCollapsed ? "chevron-up" : "chevron-down", "ic-xs"));
    const label = this.detailCollapsed ? "展开提交说明" : "收起提交说明";
    this.collapseBtn.title = label;
    this.collapseBtn.setAttribute("aria-label", label);
    this.collapseBtn.setAttribute("aria-expanded", String(!this.detailCollapsed));
  }

  private bindVerticalDrag(): void {
    this.vSplitter.addEventListener("pointerdown", (ev) => {
      if (this.detailCollapsed) return;
      ev.preventDefault();
      this.vSplitter.setPointerCapture(ev.pointerId);
      this.vSplitter.classList.add("is-dragging");
      const rect = this.splitContainer.getBoundingClientRect();
      const onMove = (e: PointerEvent) => {
        if (rect.height <= 0) return;
        this.splitRatio = clampNumber((e.clientY - rect.top) / rect.height, DETAIL_SPLIT_MIN, DETAIL_SPLIT_MAX);
        this.applySplit();
      };
      // 触控被系统取消时不会有 pointerup：一起听 pointercancel，不然这两个监听就留在 window 上了
      const onUp = () => {
        this.vSplitter.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        this.callbacks.onSplitChange(this.splitRatio);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }
}
