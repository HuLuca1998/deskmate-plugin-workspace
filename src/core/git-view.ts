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
    let ok = true;
    try {
      await this.run(batch);
    } catch {
      // 这一轮没刷成：把它要刷的并回去，下一次有失效标记来时一起重试（flush 是 void 调的，抛出去没人接，这一批也就丢了）。
      // 不马上自己重排，免得一直失败时空转
      ok = false;
      this.pending = {
        worktree: this.pending.worktree || batch.worktree,
        shared: this.pending.shared || batch.shared,
        diff: this.pending.diff || batch.diff,
      };
    } finally {
      this.running = false;
      if (ok && this.hasPending()) this.schedule({});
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

export function sectionLabel(sec: ChangeSection): string {
  return sec === "staged" ? "暂存区" : sec === "unstaged" ? "工作区" : sec === "untracked" ? "未跟踪" : "冲突";
}

export function partitionRefs(refs: readonly WorkspaceRef[]): PartitionedRefs {
  const local: WorkspaceRef[] = [];
  const remote: WorkspaceRef[] = [];
  for (const r of refs) (r.remote ? remote : local).push(r);
  return { local, remote };
}

export function formatWorktreeSummary(wt: WorkspaceWorktree): WorktreeSummary {
  const title = wt.branch ?? (wt.detached ? `游离 ${shortOid(wt.head)}` : "bare");
  const flags: string[] = [];
  if (wt.bare) flags.push("bare");
  if (wt.locked) flags.push("锁定");
  if (wt.prunable) flags.push("可清理");
  return { title, flags };
}

/** 生成线上栏上游卡的状态说明与是否分叉标记。 */
export function describeUpstream(branch: {
  upstream?: string;
  ahead: number;
  behind: number;
}): { remoteName: string; diverged: boolean; hint: string } {
  if (!branch.upstream) {
    return { remoteName: "无上游", diverged: false, hint: "当前分支尚未关联上游跟踪分支" };
  }
  const slash = branch.upstream.indexOf("/");
  const remoteName = slash > 0 ? branch.upstream.slice(0, slash) : "远端";
  const diverged = branch.behind > 0 && branch.ahead > 0;
  const hint = diverged
    ? `分支已分叉（落后 ${branch.behind}、领先 ${branch.ahead}），建议先拉取合并`
    : branch.behind > 0
      ? `落后上游 ${branch.behind} 个提交，建议拉取同步`
      : branch.ahead > 0
        ? `领先上游 ${branch.ahead} 个提交，尚未推送`
        : "已与上游分支同步";
  return { remoteName, diverged, hint };
}

export const hasMoreCommitPages = (isSubdir: boolean, fetched: number, pageSize: number): boolean =>
  !isSubdir && pageSize > 0 && fetched >= pageSize;

export const shouldStartWatch = (active: string | null, next: string, visible: boolean): boolean =>
  visible && active !== next;
