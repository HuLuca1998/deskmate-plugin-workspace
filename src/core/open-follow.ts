/** 「打开」队列、跟随状态机、行定位与 Git 目标解析纯逻辑（无 DOM 依赖）。 */
import type { OpenEvent, WorkspaceCommit } from "../sdk/deskmate.ts";
import { normalizeRelPath } from "./format.ts";
import type { ChangeItem, ClassifiedGitStatus } from "./git-status.ts";
import type { SelectedDiffTarget } from "./git-view.ts";

export const FOLLOW_ENABLED_KEY = "followEnabled";

export interface FollowState { enabled: boolean; paused: boolean }
export type FollowVisualMode = "on" | "paused" | "off";

export const readFollowEnabled = (raw: unknown): boolean => (typeof raw === "boolean" ? raw : true);
export const followVisualMode = (s: FollowState): FollowVisualMode =>
  !s.enabled ? "off" : s.paused ? "paused" : "on";

/** 点击跟随按钮：暂停态→恢复；开启态→关闭；关闭态→开启。 */
export function toggleFollowState(state: FollowState): { next: FollowState; persistEnabled: boolean | null } {
  if (state.enabled && state.paused) return { next: { enabled: true, paused: false }, persistEnabled: null };
  const enabled = !state.enabled;
  return { next: { enabled, paused: false }, persistEnabled: enabled };
}

/** 主人手动浏览后自动暂停跟随；已关闭或已暂停时无变化。 */
export const pauseFollowOnInteraction = (s: FollowState): FollowState =>
  s.enabled && !s.paused ? { enabled: true, paused: true } : s;

/** user/agent 始终执行且不受暂停影响；follow 仅开启且未暂停时生效。 */
export const shouldAcceptOpen = (event: OpenEvent, follow: FollowState): boolean =>
  event.source !== "follow" || (follow.enabled && !follow.paused);

/** 加载期暂存打开事件，连续到来只保留最后一个。 */
export class OpenQueue {
  private pending: OpenEvent | null = null;
  enqueue(event: OpenEvent): void { this.pending = event; }
  peek(): OpenEvent | null { return this.pending; }
  take(): OpenEvent | null { const cur = this.pending; this.pending = null; return cur; }
  clear(): void { this.pending = null; }
}

/**
 * 在文件树里打开一个文件夹时滚到哪（2026-12-14 用户：「打开目录，应该使用文件树，展开，并聚焦到这个目录，
 * 不要这个文件夹在最底部这种……用户还得找一下这个文件夹在哪里」）：
 * 文件夹那一行连同展开出来的内容整块已经在视野里就不动；否则把文件夹那行放到顶上、上面留 `context` 行看得出它在哪，
 * 下面露出它里面的东西。文件夹靠近列表末尾、滚不到顶上时，在末尾临时垫一段空白（tailPad）让它也能到顶上，
 * 不会停在视野最底下。返回新的 scrollTop（不用动时返回原值）和要垫的高度。
 */
export function folderRevealScrollTop(o: {
  index: number;
  /** 文件夹展开后紧跟在它下面、属于它的行数 */
  childRows: number;
  rowHeight: number;
  viewHeight: number;
  scrollTop: number;
  totalRows: number;
  context?: number;
}): { scrollTop: number; tailPad: number } {
  const context = o.context ?? 2;
  const top = o.index * o.rowHeight;
  const bottom = (o.index + 1 + o.childRows) * o.rowHeight;
  // 已经在视野上部（上 40%）且整块看得见就不挪：不为「更靠上一点」打断主人的视线
  const atTop = top - o.scrollTop <= o.viewHeight * 0.4;
  if (top >= o.scrollTop && bottom <= o.scrollTop + o.viewHeight && atTop) return { scrollTop: o.scrollTop, tailPad: 0 };
  const want = Math.max(0, top - context * o.rowHeight);
  const total = o.totalRows * o.rowHeight;
  return { scrollTop: want, tailPad: Math.max(0, want + o.viewHeight - total) };
}

/** 文件夹在扁平行里展开出来的行数：紧跟其后、路径在它下面的连续行 */
export function folderChildRows(rows: readonly { path: string }[], index: number): number {
  const dir = rows[index]?.path;
  if (dir === undefined) return 0;
  const prefix = `${dir}/`;
  let n = 0;
  for (let i = index + 1; i < rows.length && rows[i]!.path.startsWith(prefix); i++) n++;
  return n;
}

/** 返回路径的全部祖先目录（从根 "" 到直接父目录）。 */
export function ancestorDirs(relPath: string): string[] {
  const clean = normalizeRelPath(relPath);
  if (!clean) return [""];
  const parts = clean.split("/");
  const out = [""];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
    out.push(acc);
  }
  return out;
}

/** 文件不存在时找出最近的存在祖先目录，兜底返回 ""。 */
export function nearestExistingDir(relPath: string, existingDirs: ReadonlySet<string>): string {
  const ancestors = ancestorDirs(relPath);
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const dir = ancestors[i] ?? "";
    if (existingDirs.has(dir)) return dir;
  }
  return "";
}

/** 将目标行（1-based）滚到视口居中偏上（约 35% 处）。 */
export function computeLineScrollTop(line: number, totalLines: number, rowHeight: number, viewportHeight: number): number {
  if (totalLines <= 0 || rowHeight <= 0) return 0;
  const clamped = Math.max(1, Math.min(totalLines, Math.floor(line)));
  return Math.max(0, (clamped - 1) * rowHeight - Math.floor(Math.max(rowHeight, viewportHeight) * 0.35));
}

/** 计算当前视口可见的 1-based 行区间。 */
export function computeVisibleLines(scrollTop: number, viewportHeight: number, rowHeight: number, totalLines: number): [number, number] | undefined {
  if (totalLines <= 0 || rowHeight <= 0) return undefined;
  const top = Math.max(0, scrollTop);
  const first = Math.max(1, Math.min(totalLines, Math.floor(top / rowHeight) + 1));
  const last = Math.max(first, Math.min(totalLines, Math.ceil((top + Math.max(rowHeight, viewportHeight)) / rowHeight)));
  return [first, last];
}

/** gitDiff 目标按未暂存优先（冲突 / 未暂存 / 未跟踪），没有再取暂存区。 */
export function pickGitDiffForPath(classified: ClassifiedGitStatus, rawPath: string): SelectedDiffTarget | null {
  const clean = normalizeRelPath(rawPath);
  if (!clean) return null;
  const buckets: readonly ChangeItem[][] = [classified.unmerged, classified.unstaged, classified.untracked, classified.staged];
  for (const list of buckets) {
    const hit = list.find((item) => normalizeRelPath(item.path) === clean);
    if (hit) return { path: hit.path, section: hit.section, ...(hit.origPath ? { origPath: hit.origPath } : {}) };
  }
  return null;
}

/** 按提交哈希前缀匹配（大小写不敏感）。 */
export function findCommitByOid(commits: readonly WorkspaceCommit[], oid: string): WorkspaceCommit | undefined {
  const needle = oid.trim().toLowerCase();
  return needle ? commits.find((c) => c.oid.toLowerCase().startsWith(needle)) : undefined;
}

/**
 * 路径落在哪一行：单孩子链被合成一行（a/b/c），中间那几层的路径记在 compactPaths 里，也算这一行
 * （找茬「打开」#3：打开 deep/a 时树不动，因为只按行尾的路径精确找）。
 */
export function rowIndexForPath(rows: readonly { path: string; compactPaths?: readonly string[] }[], path: string): number {
  return rows.findIndex((r) => r.path === path || (r.compactPaths?.includes(path) ?? false));
}

/**
 * 只认最新的一次。预览里取改动、读提交都是异步的：结果回来时主人可能已经切回「内容」或点了别的文件，
 * 晚到的那份不能再画上去（以前只看信号有没有被中止，切页签并不中止，晚到的改动会把内容盖掉）。
 * 每次开始画一样东西调 begin()，拿回来的函数在异步之后问一句「我还是最新的吗」。
 */
export class LatestOnly {
  private seq = 0;
  begin(): () => boolean {
    const mine = ++this.seq;
    return () => mine === this.seq;
  }
}

/**
 * 行高不一样时（自动换行）看得见的是第几行到第几行（从 1 数）。edgeOf 给第 i 行（从 0 数）的上下边，
 * 各行从上到下排着：二分找第一条下边越过视口顶的、最后一条上边还没到视口底的。
 * 以前换行模式也按每行 20px 算，一行占了好几行高时，报给 agent 的「主人在看 120–160 行」其实是 40–55 行。
 */
export function visibleRowsByOffset(
  count: number,
  edgeOf: (index: number) => { top: number; bottom: number },
  scrollTop: number,
  viewportHeight: number,
): [number, number] | undefined {
  if (count <= 0) return undefined;
  const firstWhere = (pred: (index: number) => boolean): number => {
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pred(mid)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const top = Math.max(0, scrollTop);
  const bottom = top + Math.max(1, viewportHeight);
  const first = Math.min(count - 1, firstWhere((i) => edgeOf(i).bottom > top));
  const last = Math.max(first, firstWhere((i) => edgeOf(i).top >= bottom) - 1);
  return [first + 1, last + 1];
}
