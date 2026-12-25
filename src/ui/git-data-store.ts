/**
 * Git 会话视图数据层（git.html 使用）：
 * - 统一管理状态、分支、工作树、Stash、当前分支历史（headCommits）与所看分支历史（commits）；
 * - 负责只读切分支（不闪白、单调 token 防竞态）、分页加载与提交变更文件 LRU 缓存；
 */
import {
  compareBranchCommits, formatBranchCompareLabel, isSameHistoryTarget, isValidCommitOid,
  resolveViewingTarget, type HistoryTarget, type SavedHistoryTarget,
} from "../core/branch-history.ts";
import { formatApiError, shortOid } from "../core/format.ts";
import {
  formatBatchUpdateSummary, formatGitWriteError, formatPushResult, formatUpdateResult,
  type GitActionFeedback,
} from "../core/git-actions.ts";
import { classifyGitStatus, summarizeBranch, type BranchSummary, type ClassifiedGitStatus } from "../core/git-status.ts";
import { hasMoreCommitPages } from "../core/git-view.ts";
import { findCommitByOid } from "../core/open-follow.ts";
import { isTooLargeError } from "../sdk/deskmate.ts";
import type {
  GitPushPreview, WorkspaceGitApi, WorkspaceCommit, WorkspaceCommitDetail, WorkspaceNumstat, WorkspaceRef,
  WorkspaceRepo, WorkspaceStash, WorkspaceStatus, WorkspaceWorktree,
} from "../sdk/deskmate.ts";
import type { CommitBranchChip } from "./git-commit-list.ts";
import type { CommitFilesState } from "./git-commit-files.ts";
import type { IconName } from "./icons.ts";

export type CommitDetailState =
  | { status: "unsupported" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; detail: WorkspaceCommitDetail };

export const LOG_PAGE_SIZE = 50;
const COMMIT_SEARCH_BATCH = 200;
const COMMIT_SEARCH_MAX_BATCHES = 5;
const FILES_CACHE_CAP = 100;

const wrap = <T>(p: Promise<T>) =>
  p.then((val) => ({ ok: true as const, val }), (err: unknown) => ({ ok: false as const, err }));

function putBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.set(key, value);
  if (cache.size > FILES_CACHE_CAP) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export class GitDataStore {
  repoInfo: WorkspaceRepo | null = null;
  classified: ClassifiedGitStatus = classifyGitStatus(null);
  branchInfo: BranchSummary = summarizeBranch(null);
  headCommits: WorkspaceCommit[] = [];
  hasMoreHeadCommits = true;
  commits: WorkspaceCommit[] = [];
  refs: WorkspaceRef[] = [];
  worktrees: WorkspaceWorktree[] = [];
  stashes: WorkspaceStash[] = [];
  viewingTarget: HistoryTarget | null = null;
  hasMoreCommits = true;
  loadingMoreCommits = false;
  switchingBranch = false;
  logError?: string;
  refsError?: string;
  wtError?: string;
  stashError?: string;
  readonly busyBranches = new Set<string>();
  writeInFlight = false;

  detailFilesOid: string | null = null;
  detailFilesState: CommitFilesState = { status: "unsupported" };
  detailCommitOid: string | null = null;
  detailCommitState: CommitDetailState = { status: "unsupported" };

  private lastStagedNumstat: WorkspaceNumstat[] = [];
  private lastUnstagedNumstat: WorkspaceNumstat[] = [];
  private historyToken = 0;
  private filesToken = 0;
  private detailToken = 0;
  private readonly filesCache = new Map<string, WorkspaceNumstat[]>();
  private readonly detailCache = new Map<string, WorkspaceCommitDetail>();
  private readonly git: WorkspaceGitApi;
  private readonly getProject: () => string;

  constructor(git: WorkspaceGitApi, getProject: () => string) {
    this.git = git;
    this.getProject = getProject;
  }

  get canWrite(): boolean {
    return this.repoInfo?.subdir === false;
  }

  /** 依次更新一个或多个本地分支（仅快进）；完成后依赖宿主失效通知自动刷新，不重复自拉。 */
  async runUpdateBranches(
    branches: readonly string[],
    hooks: { onProgress: (text: string) => void; onBusyChange: () => void },
  ): Promise<GitActionFeedback> {
    const projectId = this.getProject();
    if (!projectId || !this.canWrite || this.writeInFlight || branches.length === 0) {
      return { tone: "warn", text: "当前不可执行更新操作" };
    }
    this.writeInFlight = true;
    const results: GitActionFeedback[] = [];
    try {
      for (let i = 0; i < branches.length; i++) {
        const branch = branches[i]!;
        this.busyBranches.add(branch);
        hooks.onBusyChange();
        hooks.onProgress(
          branches.length > 1 ? `正在更新 ${branch}（${i + 1}/${branches.length}）…` : `正在更新 ${branch}…`,
        );
        try {
          const res = await this.git.update(projectId, { branch });
          results.push(formatUpdateResult(branch, res));
        } catch (err) {
          results.push(formatGitWriteError(branch, err));
        } finally {
          this.busyBranches.delete(branch);
          hooks.onBusyChange();
        }
      }
      return formatBatchUpdateSummary(results);
    } finally {
      this.writeInFlight = false;
      hooks.onBusyChange();
    }
  }

  /** 预览交给 Git 页面确认，后台只执行确认过的那一份计划。 */
  async runPushBranch(
    branch: string,
    hooks: { onProgress: (text: string) => void; onBusyChange: () => void },
    confirm: (preview: GitPushPreview) => Promise<"push" | "force" | "cancel">,
  ): Promise<GitActionFeedback> {
    const projectId = this.getProject();
    if (!projectId || !this.canWrite || !branch || this.writeInFlight) {
      return { tone: "warn", text: "当前不可执行推送操作" };
    }
    this.writeInFlight = true;
    this.busyBranches.add(branch);
    hooks.onBusyChange();
    hooks.onProgress(`正在读取 ${branch} 的推送预览…`);
    try {
      const result = await this.git.pushPreview(projectId, branch);
      if (result.status !== "preview") return formatPushResult(branch, result);
      const { requestId } = result.preview;
      let action: "push" | "force" | "cancel" = "cancel";
      try {
        hooks.onProgress(`等待确认推送 ${branch}…`);
        action = await confirm(result.preview);
        if (action === "cancel") return formatPushResult(branch, { status: "cancelled" });
        hooks.onProgress(action === "force" ? `正在强制推送 ${branch}…` : `正在推送 ${branch}…`);
        return formatPushResult(branch, await this.git.push(projectId, { branch, force: action === "force", requestId }));
      } finally {
        if (action === "cancel") void this.git.pushCancel(requestId).catch(() => {});
      }
    } catch (err) {
      return formatGitWriteError(branch, err);
    } finally {
      this.busyBranches.delete(branch);
      this.writeInFlight = false;
      hooks.onBusyChange();
    }
  }

  resetForReload(): void {
    this.headCommits = [];
    this.commits = [];
    this.hasMoreHeadCommits = true;
    this.hasMoreCommits = true;
    this.switchingBranch = false;
    this.logError = this.refsError = this.wtError = this.stashError = undefined;
    this.detailCache.clear();
    this.cancelCommitLoads();
  }

  /** 取消在途的提交文件与提交详情请求（切到非单选提交或离开时调用）。 */
  cancelCommitLoads(): void {
    this.filesToken++;
    this.detailToken++;
  }

  cancelCommitDetailLoad(): void {
    this.detailToken++;
  }

  applySharedStatus(raw: WorkspaceStatus): void {
    this.classified = classifyGitStatus(raw, {
      stagedNumstat: this.lastStagedNumstat,
      unstagedNumstat: this.lastUnstagedNumstat,
    });
    this.branchInfo = summarizeBranch(raw);
  }

  async fetchWorktreeState(projectId: string, onShare: (status: WorkspaceStatus) => void): Promise<boolean> {
    const [statusRes, stagedStat, unstagedStat] = await Promise.all([
      this.git.status(projectId),
      this.git.numstat(projectId, { staged: true }).catch(() => []),
      this.git.numstat(projectId, { staged: false }).catch(() => []),
    ]);
    if (projectId !== this.getProject()) return false;
    this.lastStagedNumstat = stagedStat;
    this.lastUnstagedNumstat = unstagedStat;
    this.applySharedStatus(statusRes);
    onShare(statusRes);
    return true;
  }

  async fetchSharedState(projectId: string, keepCount: number, savedTarget?: SavedHistoryTarget): Promise<boolean> {
    if (this.repoInfo?.subdir) {
      this.headCommits = [];
      this.commits = [];
      this.refs = [];
      this.worktrees = [];
      this.stashes = [];
      this.viewingTarget = null;
      this.logError = this.refsError = this.wtError = this.stashError = undefined;
      this.hasMoreHeadCommits = this.hasMoreCommits = false;
      return true;
    }
    const [logOut, refsOut, wtOut, stashOut] = await Promise.all([
      wrap(this.git.log(projectId, { limit: keepCount, skip: 0 })),
      wrap(this.git.refs(projectId)),
      wrap(this.git.worktrees(projectId)),
      wrap(this.git.stashes(projectId)),
    ]);
    if (projectId !== this.getProject()) return false;
    if (refsOut.ok) { this.refs = refsOut.val; this.refsError = undefined; this.detailCache.clear(); }
    else this.refsError = formatApiError(refsOut.err, "读取分支失败");
    if (wtOut.ok) { this.worktrees = wtOut.val; this.wtError = undefined; }
    else this.wtError = formatApiError(wtOut.err, "读取工作树失败");
    if (stashOut.ok) { this.stashes = stashOut.val; this.stashError = undefined; }
    else this.stashError = formatApiError(stashOut.err, "读取 Stash 失败");
    if (logOut.ok) {
      this.headCommits = logOut.val;
      this.hasMoreHeadCommits = hasMoreCommitPages(false, this.headCommits.length, keepCount);
    }

    const candidate: SavedHistoryTarget | undefined = savedTarget ?? (this.viewingTarget
      ? {
          viewingRef: this.viewingTarget.ref,
          viewingKind: this.viewingTarget.kind,
          ...(this.viewingTarget.kind === "branch" ? { viewingRemote: this.viewingTarget.remote } : {}),
        }
      : undefined);
    this.viewingTarget = resolveViewingTarget(candidate, this.refs, this.worktrees, true);

    if (this.viewingTarget) {
      const targetOut = await wrap(this.git.log(projectId, { limit: keepCount, skip: 0, ref: this.viewingTarget.ref }));
      if (projectId !== this.getProject()) return false;
      if (targetOut.ok) {
        this.commits = targetOut.val;
        this.logError = undefined;
        this.hasMoreCommits = hasMoreCommitPages(false, this.commits.length, keepCount);
      } else {
        this.logError = formatApiError(targetOut.err, "读取分支历史失败");
      }
    } else if (logOut.ok) {
      this.commits = this.headCommits;
      this.logError = undefined;
      this.hasMoreCommits = this.hasMoreHeadCommits;
    } else {
      this.logError = formatApiError(logOut.err, "读取提交历史失败");
    }
    return true;
  }

  /** 只读切换查看分支：请求在途保留旧列表避免闪白，完成后一次原子替换。 */
  async switchTarget(nextTarget: HistoryTarget | null, onBeforeFetch: () => void): Promise<"same" | "updated" | "stale"> {
    const projectId = this.getProject();
    if (!projectId || this.repoInfo?.subdir) return "stale";

    if (nextTarget === null) {
      this.historyToken++;
      this.viewingTarget = null;
      this.switchingBranch = false;
      this.logError = undefined;
      this.commits = this.headCommits;
      this.hasMoreCommits = this.hasMoreHeadCommits;
      return "updated";
    }
    if (isSameHistoryTarget(this.viewingTarget, nextTarget) && this.commits.length > 0 && !this.logError) {
      return "same";
    }

    this.viewingTarget = nextTarget;
    this.switchingBranch = true;
    this.logError = undefined;
    onBeforeFetch();

    const token = ++this.historyToken;
    try {
      const page = await this.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: 0, ref: nextTarget.ref });
      if (token !== this.historyToken || projectId !== this.getProject()) return "stale";
      this.commits = page;
      this.hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
      this.switchingBranch = false;
      return "updated";
    } catch (err) {
      if (token !== this.historyToken || projectId !== this.getProject()) return "stale";
      this.switchingBranch = false;
      this.logError = formatApiError(err, "读取该分支提交历史失败");
      this.commits = [];
      this.hasMoreCommits = false;
      return "updated";
    }
  }

  async loadMoreCommits(onStateChange: () => void): Promise<void> {
    const projectId = this.getProject();
    if (!projectId || this.repoInfo?.subdir || !this.hasMoreCommits || this.loadingMoreCommits || this.switchingBranch) return;
    this.loadingMoreCommits = true;
    this.logError = undefined;
    onStateChange();
    const token = this.historyToken;
    const target = this.viewingTarget;
    try {
      const page = await this.git.log(projectId, {
        limit: LOG_PAGE_SIZE,
        skip: this.commits.length,
        ...(target ? { ref: target.ref } : {}),
      });
      if (token !== this.historyToken || projectId !== this.getProject()) return;
      this.commits = [...this.commits, ...page];
      this.hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
      if (!target) {
        this.headCommits = this.commits;
        this.hasMoreHeadCommits = this.hasMoreCommits;
      }
    } catch (err) {
      if (token !== this.historyToken) return;
      this.logError = formatApiError(err, "加载更早提交失败");
    } finally {
      if (token === this.historyToken) {
        this.loadingMoreCommits = false;
        onStateChange();
      }
    }
  }

  async findOrFetchCommit(oid: string): Promise<WorkspaceCommit | undefined> {
    const projectId = this.getProject();
    if (!projectId) return undefined;
    let hit = findCommitByOid(this.commits, oid);
    if (!hit && this.viewingTarget) {
      hit = findCommitByOid(this.headCommits, oid);
      if (hit) {
        this.viewingTarget = null;
        this.commits = this.headCommits;
        this.hasMoreCommits = this.hasMoreHeadCommits;
      }
    }
    const refOpt = this.viewingTarget ? { ref: this.viewingTarget.ref } : {};
    for (let step = 0; step < COMMIT_SEARCH_MAX_BATCHES && !hit && !this.repoInfo?.subdir && this.hasMoreCommits; step++) {
      const batch = await this.git.log(projectId, { limit: COMMIT_SEARCH_BATCH, skip: this.commits.length, ...refOpt }).catch(() => []);
      if (batch.length) this.commits = [...this.commits, ...batch];
      this.hasMoreCommits = hasMoreCommitPages(false, batch.length, COMMIT_SEARCH_BATCH);
      hit = findCommitByOid(batch, oid);
    }
    if (!hit && !this.repoInfo?.subdir && isValidCommitOid(oid.toLowerCase())) {
      const direct = await this.git.log(projectId, { limit: 1, skip: 0, ref: oid.toLowerCase() }).catch(() => []);
      hit = direct[0];
    }
    return hit;
  }

  getFilesState(oid: string): CommitFilesState {
    if (this.detailFilesOid === oid) return this.detailFilesState;
    const cached = this.filesCache.get(oid.toLowerCase());
    return cached ? { status: "ready", files: cached } : { status: "loading" };
  }

  async loadCommitFiles(oid: string, force: boolean, onUpdate: (oid: string, state: CommitFilesState) => void): Promise<void> {
    const cleanOid = oid.toLowerCase();
    if (!isValidCommitOid(cleanOid)) {
      this.detailFilesOid = oid;
      this.detailFilesState = { status: "error", message: "提交号格式无效，无法读取变更文件。" };
      onUpdate(oid, this.detailFilesState);
      return;
    }
    const cached = !force ? this.filesCache.get(cleanOid) : undefined;
    if (cached) {
      this.detailFilesOid = oid;
      this.detailFilesState = { status: "ready", files: cached };
      onUpdate(oid, this.detailFilesState);
      return;
    }
    const token = ++this.filesToken;
    const projectId = this.getProject();
    this.detailFilesOid = oid;
    this.detailFilesState = { status: "loading" };
    onUpdate(oid, this.detailFilesState);
    try {
      const files = await this.git.commitFiles(projectId, { commit: cleanOid });
      if (token !== this.filesToken || projectId !== this.getProject()) return;
      putBoundedCache(this.filesCache, cleanOid, files);
      this.detailFilesState = { status: "ready", files };
      onUpdate(oid, this.detailFilesState);
    } catch (err) {
      if (token !== this.filesToken || projectId !== this.getProject()) return;
      // 后台在列表不全（输出过 8 MiB）时不给半份
      this.detailFilesState = {
        status: "error",
        message: isTooLargeError(err) ? "这次提交改的文件太多，列不全。" : formatApiError(err, "读取变更文件失败。"),
      };
      onUpdate(oid, this.detailFilesState);
    }
  }

  getCommitDetailState(oid: string): CommitDetailState {
    if (this.detailCommitOid === oid) return this.detailCommitState;
    const cached = this.detailCache.get(oid.toLowerCase());
    return cached ? { status: "ready", detail: cached } : { status: "loading" };
  }

  /** 按需拉取提交正文全文与所属分支；换提交时递增 token 取消上一次在途请求。 */
  async loadCommitDetail(oid: string, force: boolean, onUpdate: (oid: string, state: CommitDetailState) => void): Promise<void> {
    const cleanOid = oid.toLowerCase();
    if (!isValidCommitOid(cleanOid)) {
      this.detailCommitOid = oid;
      this.detailCommitState = { status: "error", message: "提交号格式无效，无法读取提交详情。" };
      onUpdate(oid, this.detailCommitState);
      return;
    }
    const cached = !force ? this.detailCache.get(cleanOid) : undefined;
    if (cached) {
      this.detailToken++;
      this.detailCommitOid = oid;
      this.detailCommitState = { status: "ready", detail: cached };
      onUpdate(oid, this.detailCommitState);
      return;
    }
    const token = ++this.detailToken;
    const projectId = this.getProject();
    this.detailCommitOid = oid;
    this.detailCommitState = { status: "loading" };
    onUpdate(oid, this.detailCommitState);
    try {
      const detail = await this.git.commit(projectId, { commit: cleanOid });
      if (token !== this.detailToken || projectId !== this.getProject()) return;
      putBoundedCache(this.detailCache, cleanOid, detail);
      this.detailCommitState = { status: "ready", detail };
      onUpdate(oid, this.detailCommitState);
    } catch (err) {
      if (token !== this.detailToken || projectId !== this.getProject()) return;
      this.detailCommitState = { status: "error", message: formatApiError(err, "读取提交详情失败。") };
      onUpdate(oid, this.detailCommitState);
    }
  }

  buildHistoryBanner(): CommitBranchChip {
    if (!this.viewingTarget) {
      return {
        icon: "git-branch",
        label: this.branchInfo.label,
        title: this.branchInfo.oid ? `当前分支 ${this.branchInfo.label} (${shortOid(this.branchInfo.oid)})` : `当前分支 ${this.branchInfo.label}`,
        isForeign: false,
        loading: this.switchingBranch,
      };
    }
    const cmp = compareBranchCommits(this.commits, this.headCommits);
    const cmpLabel = formatBranchCompareLabel(cmp);
    const ic: IconName =
      this.viewingTarget.kind === "worktree" ? "layers" : this.viewingTarget.remote ? "cloud" : "git-branch";
    const prefix = this.viewingTarget.kind === "worktree"
      ? `工作树 ${this.viewingTarget.name} · `
      : this.viewingTarget.remote ? "远程分支 " : "本地分支 ";
    return {
      icon: ic,
      label: this.viewingTarget.label,
      title: `${prefix}${this.viewingTarget.label}（只读历史，当前检出为 ${this.branchInfo.label}）`,
      isForeign: true,
      ...(cmpLabel.text ? { compareText: cmpLabel.text, compareTitle: cmpLabel.title } : {}),
      loading: this.switchingBranch,
    };
  }

  compareCurrent(): ReturnType<typeof compareBranchCommits> | null {
    return this.viewingTarget ? compareBranchCommits(this.commits, this.headCommits) : null;
  }
}
