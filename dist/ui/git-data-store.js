/**
 * Git 会话视图数据层（git.html 使用）：
 * - 统一管理状态、分支、工作树、Stash、当前分支历史（headCommits）与所看分支历史（commits）；
 * - 负责只读切分支（不闪白、单调 token 防竞态）、分页加载与提交变更文件 LRU 缓存；
 * - 宿主不到 1.10 时跳过 1.10 接口并诚实返回 unsupported 状态。
 */
import { supportsGit110, supportsGitWrite } from "../core/api-version.js";
import { compareBranchCommits, formatBranchCompareLabel, isSameHistoryTarget, isValidCommitOid, resolveViewingTarget, } from "../core/branch-history.js";
import { formatApiError, shortOid } from "../core/format.js";
import { formatBatchUpdateSummary, formatGitWriteError, formatPushResult, formatUpdateResult, } from "../core/git-actions.js";
import { classifyGitStatus, summarizeBranch } from "../core/git-status.js";
import { hasMoreCommitPages } from "../core/git-view.js";
import { findCommitByOid } from "../core/open-follow.js";
export const LOG_PAGE_SIZE = 50;
const COMMIT_SEARCH_BATCH = 200;
const COMMIT_SEARCH_MAX_BATCHES = 5;
const FILES_CACHE_CAP = 100;
const wrap = (p) => p.then((val) => ({ ok: true, val }), (err) => ({ ok: false, err }));
export class GitDataStore {
    canUseBranchHistory;
    canUseCommitFiles;
    canUseCommitDetail;
    canWriteBase;
    repoInfo = null;
    classified = classifyGitStatus(null);
    branchInfo = summarizeBranch(null);
    headCommits = [];
    hasMoreHeadCommits = true;
    commits = [];
    refs = [];
    worktrees = [];
    stashes = [];
    viewingTarget = null;
    hasMoreCommits = true;
    loadingMoreCommits = false;
    switchingBranch = false;
    logError;
    refsError;
    wtError;
    stashError;
    busyBranches = new Set();
    writeInFlight = false;
    detailFilesOid = null;
    detailFilesState = { status: "unsupported" };
    detailCommitOid = null;
    detailCommitState = { status: "unsupported" };
    lastStagedNumstat = [];
    lastUnstagedNumstat = [];
    historyToken = 0;
    filesToken = 0;
    detailToken = 0;
    filesCache = new Map();
    detailCache = new Map();
    ctx;
    getProject;
    constructor(ctx, getProject) {
        this.ctx = ctx;
        this.getProject = getProject;
        this.canUseBranchHistory = supportsGit110(ctx);
        this.canUseCommitFiles = this.canUseBranchHistory && typeof ctx.git.commitFiles === "function";
        this.canUseCommitDetail = this.canUseBranchHistory && typeof ctx.git.commit === "function";
        this.canWriteBase =
            supportsGitWrite(ctx) &&
                typeof ctx.git.update === "function" &&
                typeof ctx.git.push === "function";
    }
    get canWrite() {
        return this.canWriteBase && !this.repoInfo?.subdir;
    }
    /** 依次更新一个或多个本地分支（仅快进）；完成后依赖宿主失效通知自动刷新，不重复自拉。 */
    async runUpdateBranches(branches, hooks) {
        const projectId = this.getProject();
        if (!projectId || !this.canWrite || branches.length === 0) {
            return { tone: "warn", text: "当前不可执行更新操作" };
        }
        this.writeInFlight = true;
        const results = [];
        try {
            for (let i = 0; i < branches.length; i++) {
                const branch = branches[i];
                this.busyBranches.add(branch);
                hooks.onBusyChange();
                hooks.onProgress(branches.length > 1 ? `正在更新 ${branch}（${i + 1}/${branches.length}）…` : `正在更新 ${branch}…`);
                try {
                    const res = await this.ctx.git.update(projectId, { branch });
                    results.push(formatUpdateResult(branch, res));
                }
                catch (err) {
                    results.push(formatGitWriteError(branch, err));
                }
                finally {
                    this.busyBranches.delete(branch);
                    hooks.onBusyChange();
                }
            }
            return formatBatchUpdateSummary(results);
        }
        finally {
            this.writeInFlight = false;
            hooks.onBusyChange();
        }
    }
    /** 请宿主打开推送确认框；强制推送由主人在宿主确认框内选择，等待主人答复后给出结果。 */
    async runPushBranch(branch, hooks) {
        const projectId = this.getProject();
        if (!projectId || !this.canWrite || !branch) {
            return { tone: "warn", text: "当前不可执行推送操作" };
        }
        this.writeInFlight = true;
        this.busyBranches.add(branch);
        hooks.onBusyChange();
        hooks.onProgress(`等待确认推送 ${branch}…`);
        try {
            const res = await this.ctx.git.push(projectId, { branch });
            return formatPushResult(branch, res);
        }
        catch (err) {
            return formatGitWriteError(branch, err);
        }
        finally {
            this.busyBranches.delete(branch);
            this.writeInFlight = false;
            hooks.onBusyChange();
        }
    }
    resetForReload() {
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
    cancelCommitLoads() {
        this.filesToken++;
        this.detailToken++;
    }
    cancelCommitDetailLoad() {
        this.detailToken++;
    }
    applySharedStatus(raw) {
        this.classified = classifyGitStatus(raw, {
            stagedNumstat: this.lastStagedNumstat,
            unstagedNumstat: this.lastUnstagedNumstat,
        });
        this.branchInfo = summarizeBranch(raw);
    }
    async fetchWorktreeState(projectId, onShare) {
        const [statusRes, stagedStat, unstagedStat] = await Promise.all([
            this.ctx.git.status(projectId),
            this.ctx.git.numstat(projectId, { staged: true }).catch(() => []),
            this.ctx.git.numstat(projectId, { staged: false }).catch(() => []),
        ]);
        if (projectId !== this.getProject())
            return false;
        this.lastStagedNumstat = stagedStat;
        this.lastUnstagedNumstat = unstagedStat;
        this.applySharedStatus(statusRes);
        onShare(statusRes);
        return true;
    }
    async fetchSharedState(projectId, keepCount, savedTarget) {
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
            wrap(this.ctx.git.log(projectId, { limit: keepCount, skip: 0 })),
            wrap(this.ctx.git.refs(projectId)),
            wrap(this.ctx.git.worktrees(projectId)),
            wrap(this.ctx.git.stashes(projectId)),
        ]);
        if (projectId !== this.getProject())
            return false;
        if (refsOut.ok) {
            this.refs = refsOut.val;
            this.refsError = undefined;
            this.detailCache.clear();
        }
        else
            this.refsError = formatApiError(refsOut.err, "读取分支失败");
        if (wtOut.ok) {
            this.worktrees = wtOut.val;
            this.wtError = undefined;
        }
        else
            this.wtError = formatApiError(wtOut.err, "读取工作树失败");
        if (stashOut.ok) {
            this.stashes = stashOut.val;
            this.stashError = undefined;
        }
        else
            this.stashError = formatApiError(stashOut.err, "读取 Stash 失败");
        if (logOut.ok) {
            this.headCommits = logOut.val;
            this.hasMoreHeadCommits = hasMoreCommitPages(false, this.headCommits.length, keepCount);
        }
        const candidate = savedTarget ?? (this.viewingTarget
            ? {
                viewingRef: this.viewingTarget.ref,
                viewingKind: this.viewingTarget.kind,
                ...(this.viewingTarget.kind === "branch" ? { viewingRemote: this.viewingTarget.remote } : {}),
            }
            : undefined);
        this.viewingTarget = resolveViewingTarget(candidate, this.refs, this.worktrees, this.canUseBranchHistory);
        if (this.viewingTarget) {
            const targetOut = await wrap(this.ctx.git.log(projectId, { limit: keepCount, skip: 0, ref: this.viewingTarget.ref }));
            if (projectId !== this.getProject())
                return false;
            if (targetOut.ok) {
                this.commits = targetOut.val;
                this.logError = undefined;
                this.hasMoreCommits = hasMoreCommitPages(false, this.commits.length, keepCount);
            }
            else {
                this.logError = formatApiError(targetOut.err, "读取分支历史失败");
            }
        }
        else if (logOut.ok) {
            this.commits = this.headCommits;
            this.logError = undefined;
            this.hasMoreCommits = this.hasMoreHeadCommits;
        }
        else {
            this.logError = formatApiError(logOut.err, "读取提交历史失败");
        }
        return true;
    }
    /** 只读切换查看分支：请求在途保留旧列表避免闪白，完成后一次原子替换。 */
    async switchTarget(nextTarget, onBeforeFetch) {
        const projectId = this.getProject();
        if (!projectId || this.repoInfo?.subdir)
            return "stale";
        if (nextTarget && !this.canUseBranchHistory)
            return "stale";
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
            const page = await this.ctx.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: 0, ref: nextTarget.ref });
            if (token !== this.historyToken || projectId !== this.getProject())
                return "stale";
            this.commits = page;
            this.hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
            this.switchingBranch = false;
            return "updated";
        }
        catch (err) {
            if (token !== this.historyToken || projectId !== this.getProject())
                return "stale";
            this.switchingBranch = false;
            this.logError = formatApiError(err, "读取该分支提交历史失败");
            this.commits = [];
            this.hasMoreCommits = false;
            return "updated";
        }
    }
    async loadMoreCommits(onStateChange) {
        const projectId = this.getProject();
        if (!projectId || this.repoInfo?.subdir || !this.hasMoreCommits || this.loadingMoreCommits || this.switchingBranch)
            return;
        this.loadingMoreCommits = true;
        this.logError = undefined;
        onStateChange();
        const token = this.historyToken;
        const target = this.viewingTarget;
        try {
            const page = await this.ctx.git.log(projectId, {
                limit: LOG_PAGE_SIZE,
                skip: this.commits.length,
                ...(target ? { ref: target.ref } : {}),
            });
            if (token !== this.historyToken || projectId !== this.getProject())
                return;
            this.commits = [...this.commits, ...page];
            this.hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
            if (!target) {
                this.headCommits = this.commits;
                this.hasMoreHeadCommits = this.hasMoreCommits;
            }
        }
        catch (err) {
            if (token !== this.historyToken)
                return;
            this.logError = formatApiError(err, "加载更早提交失败");
        }
        finally {
            if (token === this.historyToken) {
                this.loadingMoreCommits = false;
                onStateChange();
            }
        }
    }
    async findOrFetchCommit(oid) {
        const projectId = this.getProject();
        if (!projectId)
            return undefined;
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
            const batch = await this.ctx.git.log(projectId, { limit: COMMIT_SEARCH_BATCH, skip: this.commits.length, ...refOpt }).catch(() => []);
            if (batch.length)
                this.commits = [...this.commits, ...batch];
            this.hasMoreCommits = hasMoreCommitPages(false, batch.length, COMMIT_SEARCH_BATCH);
            hit = findCommitByOid(batch, oid);
        }
        if (!hit && this.canUseBranchHistory && !this.repoInfo?.subdir && isValidCommitOid(oid.toLowerCase())) {
            const direct = await this.ctx.git.log(projectId, { limit: 1, skip: 0, ref: oid.toLowerCase() }).catch(() => []);
            hit = direct[0];
        }
        return hit;
    }
    getFilesState(oid) {
        if (this.detailFilesOid === oid)
            return this.detailFilesState;
        if (!this.canUseCommitFiles)
            return { status: "unsupported" };
        const cached = this.filesCache.get(oid.toLowerCase());
        return cached ? { status: "ready", files: cached } : { status: "loading" };
    }
    async loadCommitFiles(oid, force, onUpdate) {
        if (!this.canUseCommitFiles) {
            this.detailFilesOid = oid;
            this.detailFilesState = { status: "unsupported" };
            onUpdate(oid, this.detailFilesState);
            return;
        }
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
            const files = await this.ctx.git.commitFiles(projectId, { commit: cleanOid });
            if (token !== this.filesToken || projectId !== this.getProject())
                return;
            this.filesCache.set(cleanOid, files);
            if (this.filesCache.size > FILES_CACHE_CAP) {
                const oldest = this.filesCache.keys().next().value;
                if (oldest)
                    this.filesCache.delete(oldest);
            }
            this.detailFilesState = { status: "ready", files };
            onUpdate(oid, this.detailFilesState);
        }
        catch (err) {
            if (token !== this.filesToken || projectId !== this.getProject())
                return;
            this.detailFilesState = { status: "error", message: formatApiError(err, "读取变更文件失败。") };
            onUpdate(oid, this.detailFilesState);
        }
    }
    getCommitDetailState(oid) {
        if (this.detailCommitOid === oid)
            return this.detailCommitState;
        if (!this.canUseCommitDetail)
            return { status: "unsupported" };
        const cached = this.detailCache.get(oid.toLowerCase());
        return cached ? { status: "ready", detail: cached } : { status: "loading" };
    }
    /** 按需拉取提交正文全文与所属分支；换提交时递增 token 取消上一次在途请求，宿主 <1.10 静默跳过。 */
    async loadCommitDetail(oid, force, onUpdate) {
        if (!this.canUseCommitDetail) {
            this.detailCommitOid = oid;
            this.detailCommitState = { status: "unsupported" };
            onUpdate(oid, this.detailCommitState);
            return;
        }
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
            const detail = await this.ctx.git.commit(projectId, { commit: cleanOid });
            if (token !== this.detailToken || projectId !== this.getProject())
                return;
            this.detailCache.set(cleanOid, detail);
            if (this.detailCache.size > FILES_CACHE_CAP) {
                const oldest = this.detailCache.keys().next().value;
                if (oldest)
                    this.detailCache.delete(oldest);
            }
            this.detailCommitState = { status: "ready", detail };
            onUpdate(oid, this.detailCommitState);
        }
        catch (err) {
            if (token !== this.detailToken || projectId !== this.getProject())
                return;
            this.detailCommitState = { status: "error", message: formatApiError(err, "读取提交详情失败。") };
            onUpdate(oid, this.detailCommitState);
        }
    }
    buildHistoryBanner() {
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
        const ic = this.viewingTarget.kind === "worktree" ? "layers" : this.viewingTarget.remote ? "cloud" : "git-branch";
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
    compareCurrent() {
        return this.viewingTarget ? compareBranchCommits(this.commits, this.headCommits) : null;
    }
}
