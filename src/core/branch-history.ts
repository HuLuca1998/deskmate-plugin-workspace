/**
 * 分支提交历史切换、相对当前分支提交对比、提交文件汇总与分页判断纯逻辑（无 DOM 依赖）。
 */
import type {
  WorkspaceCommit,
  WorkspaceNumstat,
  WorkspaceRef,
  WorkspaceStash,
  WorkspaceWorktree,
} from "../sdk/deskmate.ts";
import { shortOid } from "./format.ts";

/** 中栏「历史」正在查看的目标；null 代表当前检出分支。 */
export type HistoryTarget =
  | { kind: "branch"; ref: string; label: string; remote: boolean }
  | { kind: "worktree"; name: string; ref: string; label: string; detached: boolean };

/** 后台 git.commit / git.commitFiles / git.diff(commit) 只接受 7~64 位小写十六进制提交号（sha256 仓库是 64 位）。 */
const COMMIT_OID_RE = /^[0-9a-f]{7,64}$/;

export function isValidCommitOid(oid: string | undefined): oid is string {
  return typeof oid === "string" && COMMIT_OID_RE.test(oid);
}

/** 从分支行生成历史目标；点击当前检出的本地分支时归一化为 null（当前分支）。 */
export function historyTargetFromRef(ref: WorkspaceRef): HistoryTarget | null {
  if (!ref.remote && ref.current) return null;
  return { kind: "branch", ref: ref.name, label: ref.name, remote: ref.remote };
}

/** 从工作树行生成历史目标；当前工作树回 null，bare 且无 HEAD 时返回 "unavailable"。 */
export function historyTargetFromWorktree(wt: WorkspaceWorktree): HistoryTarget | null | "unavailable" {
  if (wt.current) return null;
  if (wt.branch) {
    return { kind: "worktree", name: wt.name, ref: wt.branch, label: wt.branch, detached: false };
  }
  if (wt.head && isValidCommitOid(wt.head.toLowerCase())) {
    const oid = wt.head.toLowerCase();
    return {
      kind: "worktree",
      name: wt.name,
      ref: oid,
      label: `${wt.name} @ ${shortOid(oid)}`,
      detached: true,
    };
  }
  return "unavailable";
}

export function isSameHistoryTarget(a: HistoryTarget | null, b: HistoryTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.ref !== b.ref) return false;
  if (a.kind === "branch" && b.kind === "branch") return a.remote === b.remote;
  if (a.kind === "worktree" && b.kind === "worktree") return a.name === b.name;
  return false;
}

export interface SavedHistoryTarget {
  viewingRef?: string;
  viewingKind?: "branch" | "worktree";
  viewingRemote?: boolean;
}

/**
 * 校验并恢复上次查看的目标：
 * - 宿主不到 1.10 时固定回退当前分支（null）；
 * - 目标分支或工作树已不存在时自动回退当前分支；
 * - 目标恰好是当前检出的本地分支或工作树时归一化为 null。
 */
export function resolveViewingTarget(
  saved: SavedHistoryTarget | undefined,
  refs: readonly WorkspaceRef[],
  worktrees: readonly WorkspaceWorktree[],
  canUse110: boolean,
): HistoryTarget | null {
  if (!canUse110 || !saved?.viewingRef) return null;
  if (saved.viewingKind === "worktree") {
    const wt = worktrees.find(
      (w) =>
        (w.branch && w.branch === saved.viewingRef) ||
        (w.head && w.head.toLowerCase() === saved.viewingRef!.toLowerCase()),
    );
    if (!wt) return null;
    const t = historyTargetFromWorktree(wt);
    return t === "unavailable" ? null : t;
  }
  const hit = refs.find(
    (r) =>
      r.name === saved.viewingRef &&
      (saved.viewingRemote === undefined || r.remote === saved.viewingRemote),
  );
  return hit ? historyTargetFromRef(hit) : null;
}

/** 计算引用树里应当带「正在看」标记的行 ID（与当前检出 is-current 严格区分）。 */
export function resolveViewingRowId(opts: {
  canUse110: boolean;
  target: HistoryTarget | null;
  selectedStash: WorkspaceStash | null;
  refs: readonly WorkspaceRef[];
  worktrees: readonly WorkspaceWorktree[];
  onHistoryTab: boolean;
}): string | null {
  if (!opts.canUse110) return null;
  if (opts.selectedStash) {
    return `stash:${opts.selectedStash.ref}:${opts.selectedStash.oid}`;
  }
  if (opts.target?.kind === "branch") {
    return `${opts.target.remote ? "remote" : "local"}:ref:${opts.target.ref}`;
  }
  if (opts.target?.kind === "worktree") {
    const wtTarget = opts.target;
    const wt = opts.worktrees.find(
      (w) =>
        w.name === wtTarget.name &&
        (w.branch === wtTarget.ref || w.head?.toLowerCase() === wtTarget.ref),
    );
    return wt ? `wt:${wt.name}:${wt.head ?? ""}` : null;
  }
  if (opts.onHistoryTab) {
    const cur = opts.refs.find((r) => !r.remote && r.current);
    return cur ? `local:ref:${cur.name}` : null;
  }
  return null;
}

export interface BranchCommitComparison {
  /** 是否在已加载窗口内找到了与当前分支的共同提交；未找到时不猜测、不误标 */
  comparable: boolean;
  /** 仅存在于所查看分支、不在当前分支上的提交 OID 集合 */
  uniqueOids: ReadonlySet<string>;
  /** 相对当前分支多出的提交数 */
  aheadCount: number;
  /** 相对当前分支缺少的提交数 */
  behindCount: number;
}

function collectReachableAncestors(
  commits: readonly WorkspaceCommit[],
  seeds: ReadonlySet<string>,
): Set<string> {
  const byOid = new Map<string, WorkspaceCommit>();
  for (const c of commits) byOid.set(c.oid, c);
  const visited = new Set<string>();
  const stack: string[] = [];
  for (const oid of seeds) {
    if (byOid.has(oid) && !visited.has(oid)) {
      visited.add(oid);
      stack.push(oid);
    }
  }
  while (stack.length > 0) {
    const oid = stack.pop()!;
    const commit = byOid.get(oid);
    if (!commit) continue;
    for (const p of commit.parents) {
      if (byOid.has(p) && !visited.has(p)) {
        visited.add(p);
        stack.push(p);
      }
    }
  }
  return visited;
}

/**
 * 零额外 git 调用对比「所看分支历史」与「当前分支已加载历史」：
 * - 先找两边已加载提交的交集作为共同祖先种子；
 * - 沿 parents 指针向上/向旧传播共享集合，确保翻页加载更早历史时旧共同提交绝不被误标为独有；
 * - 窗口内无交集时返回 comparable: false，诚实不展示错误计数。
 */
export function compareBranchCommits(
  viewingCommits: readonly WorkspaceCommit[],
  currentCommits: readonly WorkspaceCommit[],
): BranchCommitComparison {
  if (viewingCommits.length === 0 || currentCommits.length === 0) {
    return { comparable: false, uniqueOids: new Set(), aheadCount: 0, behindCount: 0 };
  }
  const currentSet = new Set(currentCommits.map((c) => c.oid));
  const seeds = new Set<string>();
  for (const c of viewingCommits) {
    if (currentSet.has(c.oid)) seeds.add(c.oid);
  }
  if (seeds.size === 0) {
    return { comparable: false, uniqueOids: new Set(), aheadCount: 0, behindCount: 0 };
  }
  const sharedInViewing = collectReachableAncestors(viewingCommits, seeds);
  const sharedInCurrent = collectReachableAncestors(currentCommits, seeds);
  const uniqueOids = new Set<string>();
  for (const c of viewingCommits) {
    if (!sharedInViewing.has(c.oid)) uniqueOids.add(c.oid);
  }
  let behindCount = 0;
  for (const c of currentCommits) {
    if (!sharedInCurrent.has(c.oid)) behindCount++;
  }
  return {
    comparable: true,
    uniqueOids,
    aheadCount: uniqueOids.size,
    behindCount,
  };
}

/** 生成紧凑的相对当前分支对比文案（空串表示无法对比）。 */
export function formatBranchCompareLabel(cmp: BranchCommitComparison | null): { text: string; title: string } {
  if (!cmp || !cmp.comparable) return { text: "", title: "" };
  const { aheadCount: a, behindCount: b } = cmp;
  if (a === 0 && b === 0) {
    return { text: "与当前一致", title: "该分支与当前检出分支指向同一提交" };
  }
  if (a > 0 && b > 0) {
    return {
      text: `+${a} / −${b}`,
      title: `相对当前分支：多 ${a} 条独有提交（带圆点标记），少 ${b} 条提交`,
    };
  }
  if (a > 0) {
    return {
      text: `领先 ${a}`,
      title: `相对当前分支领先 ${a} 条独有提交（带圆点标记）`,
    };
  }
  return {
    text: `落后 ${b}`,
    title: `相对当前分支落后 ${b} 条提交`,
  };
}

export type CommitKind = "merge" | "initial" | "normal";

export function classifyCommitKind(commit: Pick<WorkspaceCommit, "parents">): CommitKind {
  if (commit.parents.length > 1) return "merge";
  if (commit.parents.length === 0) return "initial";
  return "normal";
}

export interface CommitFilesSummary {
  fileCount: number;
  totalAdded: number;
  totalDeleted: number;
  binaryCount: number;
}

/** 汇总一次提交变更文件总数、文本增删总行数与二进制文件数。 */
export function summarizeCommitFiles(files: readonly WorkspaceNumstat[]): CommitFilesSummary {
  let totalAdded = 0;
  let totalDeleted = 0;
  let binaryCount = 0;
  for (const f of files) {
    if (f.added === null && f.deleted === null) {
      binaryCount++;
    } else {
      if (f.added && f.added > 0) totalAdded += f.added;
      if (f.deleted && f.deleted > 0) totalDeleted += f.deleted;
    }
  }
  return { fileCount: files.length, totalAdded, totalDeleted, binaryCount };
}

/** 历史列表滚到底部附近时是否应自动触发下一页加载。 */
export function shouldAutoLoadMore(opts: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  hasMore: boolean;
  loading: boolean;
  hasError: boolean;
  thresholdPx?: number;
}): boolean {
  if (!opts.hasMore || opts.loading || opts.hasError) return false;
  if (opts.clientHeight <= 0 || opts.scrollHeight <= opts.clientHeight) return false;
  const threshold = opts.thresholdPx ?? 72;
  return opts.scrollTop + opts.clientHeight >= opts.scrollHeight - threshold;
}

/** 搜索时一个词最多自动往下翻几页（一页 50 条）：再多就停下来让主人决定，免得打错一个字把整个历史都拉下来 */
export const SEARCH_AUTO_PAGES_MAX = 10;

/**
 * 提交搜索只筛已经加载的那几页。结果少到列表没有滚动条时，滚到底自动加载就触发不了，以前只能一下一下点
 * 「加载更早提交继续查找」——在几万条提交里找半年前的一条要点几百次。结果还没铺满一屏、后面还有历史时自己接着翻，
 * 每个词有上限。
 */
export function shouldAutoContinueSearch(o: {
  filtering: boolean;
  hasMore: boolean;
  loading: boolean;
  hasError: boolean;
  /** 列表里现在有几行（含末尾的翻页行） */
  rows: number;
  rowHeight: number;
  viewHeight: number;
  /** 这个词已经自动翻了几页 */
  autoPages: number;
  maxAutoPages?: number;
}): boolean {
  if (!o.filtering || !o.hasMore || o.loading || o.hasError) return false;
  if (o.autoPages >= (o.maxAutoPages ?? SEARCH_AUTO_PAGES_MAX)) return false;
  return o.viewHeight > 0 && o.rows * o.rowHeight <= o.viewHeight;
}
