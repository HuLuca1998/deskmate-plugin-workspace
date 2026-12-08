import { normalizeRelPath, shortOid } from "./format.js";
/**
 * 收到宿主失效通知时，按通知类型做细粒度刷新规划：
 * - resyncRequired：重取 worktree + shared + 当前 diff；
 * - git.worktree：只重取 status + numstat（及当前 diff）；
 * - git.shared：只重取 log + refs + worktrees + stashes；
 * - 其余仅在当前打开 diff 文件受影响时重取 diff。
 */
export function planGitInvalidation(notice, selectedDiffPath) {
    const cleanSelected = selectedDiffPath ? normalizeRelPath(selectedDiffPath) : null;
    if (notice.resyncRequired) {
        return { reloadWorktree: true, reloadShared: true, reloadSelectedDiff: Boolean(cleanSelected) };
    }
    const reloadWorktree = Boolean(notice.git?.worktree);
    const reloadShared = Boolean(notice.git?.shared);
    const touched = Boolean(cleanSelected &&
        (reloadWorktree ||
            notice.dirsOnly ||
            notice.invalidatedFiles.some((f) => normalizeRelPath(f) === cleanSelected)));
    return { reloadWorktree, reloadShared, reloadSelectedDiff: touched };
}
/**
 * 300ms 尾随防抖 + 1000ms 最长必刷 + 单飞调度器：
 * 合并连续到达的失效标记，运行期间新到的标记并入下一轮，防止并发踩踏与持续写盘饿死。
 */
export class GitRefreshCoalescer {
    pending = { worktree: false, shared: false, diff: false };
    debounceTimer = null;
    maxWaitTimer = null;
    running = false;
    debounceMs;
    maxWaitMs;
    run;
    constructor(run, opts) {
        this.run = run;
        this.debounceMs = opts?.debounceMs ?? 300;
        this.maxWaitMs = opts?.maxWaitMs ?? 1000;
    }
    schedule(flags) {
        if (flags.worktree)
            this.pending.worktree = true;
        if (flags.shared)
            this.pending.shared = true;
        if (flags.diff)
            this.pending.diff = true;
        if (!this.hasPending() || this.running)
            return;
        if (this.debounceTimer !== null)
            clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => void this.flush(), this.debounceMs);
        if (this.maxWaitTimer === null) {
            this.maxWaitTimer = setTimeout(() => void this.flush(), this.maxWaitMs);
        }
    }
    cancel() {
        this.clearTimers();
        this.pending = { worktree: false, shared: false, diff: false };
    }
    hasPending() {
        return this.pending.worktree || this.pending.shared || this.pending.diff;
    }
    clearTimers() {
        if (this.debounceTimer !== null) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
        if (this.maxWaitTimer !== null) {
            clearTimeout(this.maxWaitTimer);
            this.maxWaitTimer = null;
        }
    }
    async flush() {
        this.clearTimers();
        if (this.running || !this.hasPending())
            return;
        const batch = this.pending;
        this.pending = { worktree: false, shared: false, diff: false };
        this.running = true;
        try {
            await this.run(batch);
        }
        finally {
            this.running = false;
            if (this.hasPending())
                this.schedule({});
        }
    }
}
/**
 * 刷新改动列表后决定右侧应选中的 Diff 目标：
 * 若原选中项（同路径同分组）仍在列表中则保留，否则回退到第一项改动，无改动返回 null。
 */
export function resolveSelectedDiffTarget(classified, current) {
    const allItems = [
        ...classified.unmerged,
        ...classified.staged,
        ...classified.unstaged,
        ...classified.untracked,
    ];
    const kept = current
        ? allItems.find((i) => i.path === current.path && i.section === current.section)
        : undefined;
    const pick = kept ?? allItems[0];
    if (!pick)
        return null;
    return {
        path: pick.path,
        section: pick.section,
        ...(pick.origPath ? { origPath: pick.origPath } : {}),
    };
}
/** 改动分组到中文短标签的映射。 */
export function sectionLabel(sec) {
    switch (sec) {
        case "staged":
            return "暂存区";
        case "unstaged":
            return "工作区";
        case "untracked":
            return "未跟踪";
        case "unmerged":
            return "冲突";
    }
}
/** 把引用列表拆分为本地分支与远程分支。 */
export function partitionRefs(refs) {
    const local = [];
    const remote = [];
    for (const r of refs) {
        if (r.remote)
            remote.push(r);
        else
            local.push(r);
    }
    return { local, remote };
}
/** 提取工作树展示标题与状态标签列表。 */
export function formatWorktreeSummary(wt) {
    const title = wt.branch ?? (wt.detached ? `游离 ${shortOid(wt.head)}` : "bare");
    const flags = [];
    if (wt.bare)
        flags.push("bare");
    if (wt.locked)
        flags.push("锁定");
    if (wt.prunable)
        flags.push("可清理");
    return { title, flags };
}
/** 判断提交历史是否还有下一页可加载。 */
export function hasMoreCommitPages(isSubdir, fetchedCount, pageSize) {
    return !isSubdir && pageSize > 0 && fetchedCount >= pageSize;
}
/**
 * 判断是否需要建立新的工作区监听：
 * 页面不可见时不监听；已在监听同一个项目时不重复退订再订阅，
 * 避免宿主 watch 成功后下发初始 resyncRequired 触发「重拉 → 重订 → 再 resync」死循环。
 */
export function shouldStartWatch(activeWatchedProject, nextProject, visible) {
    return visible && activeWatchedProject !== nextProject;
}
