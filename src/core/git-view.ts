/**
 * Git 页面纯逻辑视图状态与失效规划（无 DOM 依赖，可独立单测）。
 */
import type {
  WorkspaceInvalidation,
  WorkspaceRef,
  WorkspaceWorktree,
} from "../sdk/deskmate.ts";
import { normalizeRelPath, shortOid } from "./format.ts";
import type { ChangeItem, ChangeSection, ClassifiedGitStatus } from "./git-status.ts";

export interface SelectedDiffTarget {
  path: string;
  section: ChangeSection;
  origPath?: string;
}

export interface GitInvalidationPlan {
  reloadWorktree: boolean;
  reloadShared: boolean;
  reloadSelectedDiff: boolean;
}

export interface GitRefreshFlags {
  worktree: boolean;
  shared: boolean;
  diff: boolean;
}

export interface PartitionedRefs {
  local: WorkspaceRef[];
  remote: WorkspaceRef[];
}

export interface WorktreeSummary {
  title: string;
  flags: string[];
}

/**
 * 收到宿主失效通知时，按通知类型做细粒度刷新规划：
 * - resyncRequired：重取 worktree + shared + 当前 diff；
 * - git.worktree：只重取 status + numstat（及当前 diff）；
 * - git.shared：只重取 log + refs + worktrees + stashes；
 * - 其余仅在当前打开 diff 文件受影响时重取 diff。
 */
export function planGitInvalidation(
  notice: WorkspaceInvalidation,
  selectedDiffPath: string | null,
): GitInvalidationPlan {
  const cleanSelected = selectedDiffPath ? normalizeRelPath(selectedDiffPath) : null;
  if (notice.resyncRequired) {
    return { reloadWorktree: true, reloadShared: true, reloadSelectedDiff: Boolean(cleanSelected) };
  }
  const reloadWorktree = Boolean(notice.git?.worktree);
  const reloadShared = Boolean(notice.git?.shared);
  const touched = Boolean(
    cleanSelected &&
      (reloadWorktree ||
        notice.dirsOnly ||
        notice.invalidatedFiles.some((f) => normalizeRelPath(f) === cleanSelected)),
  );
  return { reloadWorktree, reloadShared, reloadSelectedDiff: touched };
}

/**
 * 300ms 尾随防抖 + 1000ms 最长必刷 + 单飞调度器：
 * 合并连续到达的失效标记，运行期间新到的标记并入下一轮，防止并发踩踏与持续写盘饿死。
 */
export class GitRefreshCoalescer {
  private pending: GitRefreshFlags = { worktree: false, shared: false, diff: false };
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly run: (flags: GitRefreshFlags) => Promise<void>;

  constructor(
    run: (flags: GitRefreshFlags) => Promise<void>,
    opts?: { debounceMs?: number; maxWaitMs?: number },
  ) {
    this.run = run;
    this.debounceMs = opts?.debounceMs ?? 300;
    this.maxWaitMs = opts?.maxWaitMs ?? 1000;
  }

  schedule(flags: Partial<GitRefreshFlags>): void {
    if (flags.worktree) this.pending.worktree = true;
    if (flags.shared) this.pending.shared = true;
    if (flags.diff) this.pending.diff = true;
    if (!this.hasPending() || this.running) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => void this.flush(), this.debounceMs);
    if (this.maxWaitTimer === null) {
      this.maxWaitTimer = setTimeout(() => void this.flush(), this.maxWaitMs);
    }
  }

  cancel(): void {
    this.clearTimers();
    this.pending = { worktree: false, shared: false, diff: false };
  }

  private hasPending(): boolean {
    return this.pending.worktree || this.pending.shared || this.pending.diff;
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
    if (this.maxWaitTimer !== null) { clearTimeout(this.maxWaitTimer); this.maxWaitTimer = null; }
  }

  private async flush(): Promise<void> {
    this.clearTimers();
    if (this.running || !this.hasPending()) return;
    const batch = this.pending;
    this.pending = { worktree: false, shared: false, diff: false };
    this.running = true;
    try {
      await this.run(batch);
    } finally {
      this.running = false;
      if (this.hasPending()) this.schedule({});
    }
  }
}

/**
 * 刷新改动列表后决定右侧应选中的 Diff 目标：
 * 若原选中项（同路径同分组）仍在列表中则保留，否则回退到第一项改动，无改动返回 null。
 */
export function resolveSelectedDiffTarget(
  classified: ClassifiedGitStatus,
  current: SelectedDiffTarget | null,
): SelectedDiffTarget | null {
  const allItems: ChangeItem[] = [
    ...classified.unmerged,
    ...classified.staged,
    ...classified.unstaged,
    ...classified.untracked,
  ];
  const kept = current
    ? allItems.find((i) => i.path === current.path && i.section === current.section)
    : undefined;
  const pick = kept ?? allItems[0];
  if (!pick) return null;
  return {
    path: pick.path,
    section: pick.section,
    ...(pick.origPath ? { origPath: pick.origPath } : {}),
  };
}

/** 改动分组到中文短标签的映射。 */
export function sectionLabel(sec: ChangeSection): string {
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
export function partitionRefs(refs: readonly WorkspaceRef[]): PartitionedRefs {
  const local: WorkspaceRef[] = [];
  const remote: WorkspaceRef[] = [];
  for (const r of refs) {
    if (r.remote) remote.push(r);
    else local.push(r);
  }
  return { local, remote };
}

/** 提取工作树展示标题与状态标签列表。 */
export function formatWorktreeSummary(wt: WorkspaceWorktree): WorktreeSummary {
  const title = wt.branch ?? (wt.detached ? `游离 ${shortOid(wt.head)}` : "bare");
  const flags: string[] = [];
  if (wt.bare) flags.push("bare");
  if (wt.locked) flags.push("锁定");
  if (wt.prunable) flags.push("可清理");
  return { title, flags };
}

/** 判断提交历史是否还有下一页可加载。 */
export function hasMoreCommitPages(
  isSubdir: boolean,
  fetchedCount: number,
  pageSize: number,
): boolean {
  return !isSubdir && pageSize > 0 && fetchedCount >= pageSize;
}

/**
 * 判断是否需要建立新的工作区监听：
 * 页面不可见时不监听；已在监听同一个项目时不重复退订再订阅，
 * 避免宿主 watch 成功后下发初始 resyncRequired 触发「重拉 → 重订 → 再 resync」死循环。
 */
export function shouldStartWatch(
  activeWatchedProject: string | null,
  nextProject: string,
  visible: boolean,
): boolean {
  return visible && activeWatchedProject !== nextProject;
}
