import type { WorkspaceNumstat, WorkspaceStatus, WorkspaceStatusFile } from "../sdk/deskmate.ts";
import { normalizeRelPath } from "./format.ts";

export type GitTone = "ok" | "warn" | "danger" | "ignored";
export type ChangeSection = "unmerged" | "staged" | "unstaged" | "untracked";

export interface ChangeItem {
  path: string;
  origPath?: string;
  section: ChangeSection;
  badge: string;
  tone: GitTone;
  added: number | null;
  deleted: number | null;
}

export interface FileGitDecoration { badge: string; tone: GitTone; ignored: boolean; }

export interface ClassifiedGitStatus {
  unmerged: ChangeItem[];
  staged: ChangeItem[];
  unstaged: ChangeItem[];
  untracked: ChangeItem[];
  ignoredPaths: Set<string>;
  fileDecorations: Map<string, FileGitDecoration>;
  dirtyDirs: Map<string, Exclude<GitTone, "ignored">>;
  dirtyDirCounts: Map<string, number>;
  totalChanges: number;
}

export interface BranchSummary {
  label: string;
  detached: boolean;
  oid: string;
  upstream?: string;
  ahead: number;
  behind: number;
}

const TONE_PRIORITY: Record<Exclude<GitTone, "ignored">, number> = { ok: 1, warn: 2, danger: 3 };
const toneForCode = (c: string): Exclude<GitTone, "ignored"> =>
  c === "A" || c === "?" ? "ok" : c === "D" || c === "U" ? "danger" : "warn";
const badgeForCode = (c: string, kind: WorkspaceStatusFile["kind"]): string =>
  kind === "unmerged" ? "U" : kind === "untracked" ? "?" : "AMDRCT".includes(c) && c.length === 1 ? c : "M";

/**
 * 一个（已经规范过的）路径的各级父目录，从近到远。按斜杠往前找，不反复跑正则：
 * 没忽略的 node_modules 能有十万条未跟踪文件，每次刷新每条都要逐层走两遍。
 */
function eachAncestor(relPath: string, visit: (dir: string) => void): void {
  for (let i = relPath.lastIndexOf("/"); i > 0; i = relPath.lastIndexOf("/", i - 1)) visit(relPath.slice(0, i));
}

function markAncestors(dirtyDirs: Map<string, Exclude<GitTone, "ignored">>, relPath: string, tone: Exclude<GitTone, "ignored">): void {
  eachAncestor(relPath, (d) => {
    const prev = dirtyDirs.get(d);
    if (!prev || TONE_PRIORITY[tone] > TONE_PRIORITY[prev]) dirtyDirs.set(d, tone);
  });
}

const numstatMap = (list?: readonly WorkspaceNumstat[]) =>
  new Map((list ?? []).map((i) => [normalizeRelPath(i.path), i]));

/** 归类 porcelain v2 状态（统一状态字母：M/A/D/R/?/U，忽略无字母）并计算目录脏点与计数。 */
export function classifyGitStatus(
  status: WorkspaceStatus | null | undefined,
  opts?: { stagedNumstat?: readonly WorkspaceNumstat[]; unstagedNumstat?: readonly WorkspaceNumstat[] },
): ClassifiedGitStatus {
  const unmerged: ChangeItem[] = [];
  const staged: ChangeItem[] = [];
  const unstaged: ChangeItem[] = [];
  const untracked: ChangeItem[] = [];
  const ignoredPaths = new Set<string>();
  const fileDecorations = new Map<string, FileGitDecoration>();
  const dirtyDirs = new Map<string, Exclude<GitTone, "ignored">>();
  const dirtyDirCounts = new Map<string, number>();
  if (!status) {
    return { unmerged, staged, unstaged, untracked, ignoredPaths, fileDecorations, dirtyDirs, dirtyDirCounts, totalChanges: 0 };
  }

  const sStats = numstatMap(opts?.stagedNumstat);
  const uStats = numstatMap(opts?.unstagedNumstat);

  for (const raw of status.files) {
    const p = normalizeRelPath(raw.path);
    if (!p) continue;
    const orig = raw.origPath ? normalizeRelPath(raw.origPath) : undefined;
    if (raw.kind === "ignored") {
      ignoredPaths.add(p);
      fileDecorations.set(p, { badge: "", tone: "ignored", ignored: true });
      continue;
    }
    if (raw.kind === "untracked" || raw.kind === "unmerged") {
      const isU = raw.kind === "unmerged";
      const badge = isU ? "U" : "?";
      const tone: Exclude<GitTone, "ignored"> = isU ? "danger" : "ok";
      (isU ? unmerged : untracked).push({ path: p, section: raw.kind, badge, tone, added: null, deleted: null });
      fileDecorations.set(p, { badge, tone, ignored: false });
      markAncestors(dirtyDirs, p, tone);
      continue;
    }

    let bestTone: Exclude<GitTone, "ignored"> | undefined;
    let bestBadge = "M";
    const sides: [string, ChangeSection, ChangeItem[], Map<string, WorkspaceNumstat>][] = [
      [raw.x, "staged", staged, sStats],
      [raw.y, "unstaged", unstaged, uStats],
    ];
    for (const [code, section, bucket, stats] of sides) {
      if (code === "." || code === " " || code === "") continue;
      const badge = badgeForCode(code, raw.kind);
      const tone = toneForCode(badge);
      const st = stats.get(p);
      bucket.push({ path: p, ...(orig ? { origPath: orig } : {}), section, badge, tone, added: st ? st.added : null, deleted: st ? st.deleted : null });
      if (!bestTone || TONE_PRIORITY[tone] > TONE_PRIORITY[bestTone]) { bestTone = tone; bestBadge = badge; }
    }
    if (bestTone) {
      fileDecorations.set(p, { badge: bestBadge, tone: bestTone, ignored: false });
      markAncestors(dirtyDirs, p, bestTone);
    }
  }

  const byPath = (a: ChangeItem, b: ChangeItem) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const unique = new Set<string>();
  for (const list of [unmerged, staged, unstaged, untracked]) {
    list.sort(byPath);
    for (const item of list) unique.add(item.path);
  }
  for (const rel of unique) eachAncestor(rel, (d) => dirtyDirCounts.set(d, (dirtyDirCounts.get(d) ?? 0) + 1));
  return { unmerged, staged, unstaged, untracked, ignoredPaths, fileDecorations, dirtyDirs, dirtyDirCounts, totalChanges: unique.size };
}

const BADGE_LABELS: Record<string, string> = {
  M: "已修改", A: "已添加", D: "已删除", R: "已改名", C: "已复制", T: "类型变了", "?": "未跟踪", U: "有冲突",
};
/** 状态字母的中文说法（行尾那个字母的悬停提示和读屏文字） */
export const gitBadgeLabel = (badge: string): string => BADGE_LABELS[badge] ?? "有改动";

export const GIT_STATUS_TOPIC = "git-status";

export function parseGitStatusMessage(raw: unknown): { project: string; status: WorkspaceStatus } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.project !== "string" || !o.project || !o.status || typeof o.status !== "object") return null;
  const st = o.status as Record<string, unknown>;
  if (!st.branch || typeof st.branch !== "object" || !Array.isArray(st.files)) return null;
  return { project: o.project, status: st as unknown as WorkspaceStatus };
}

export function summarizeBranch(status: WorkspaceStatus | null | undefined): BranchSummary {
  const b = status?.branch;
  const oid = b?.oid ? b.oid.slice(0, 7) : "";
  return {
    label: b?.head ?? (oid ? `游离 ${oid}` : "未提交"),
    detached: !b?.head && Boolean(oid),
    oid,
    ...(b?.upstream ? { upstream: b.upstream } : {}),
    ahead: b?.ahead ?? 0,
    behind: b?.behind ?? 0,
  };
}
