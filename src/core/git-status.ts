import type {
  WorkspaceNumstat,
  WorkspaceStatus,
  WorkspaceStatusFile,
} from "../sdk/deskmate.ts";
import { normalizeRelPath, parentDir } from "./format.ts";

/** 语义色档位（映射到主题变量 --ok / --warn / --destructive / --muted-foreground）。 */
export type GitTone = "ok" | "warn" | "danger" | "ignored";

export type ChangeSection = "unmerged" | "staged" | "unstaged" | "untracked";

export interface ChangeItem {
  path: string;
  origPath?: string;
  section: ChangeSection;
  /** 单字母状态标记：M / A / D / R / C / U / ? */
  badge: string;
  tone: GitTone;
  added: number | null;
  deleted: number | null;
}

export interface FileGitDecoration {
  badge: string;
  tone: GitTone;
  ignored: boolean;
}

export interface ClassifiedGitStatus {
  unmerged: ChangeItem[];
  staged: ChangeItem[];
  unstaged: ChangeItem[];
  untracked: ChangeItem[];
  ignoredPaths: Set<string>;
  /** 供文件树按路径查色的映射表。 */
  fileDecorations: Map<string, FileGitDecoration>;
  /** 折叠目录内含改动时用于画小点：目录路径 → 最高优先级语义色。 */
  dirtyDirs: Map<string, Exclude<GitTone, "ignored">>;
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

const TONE_PRIORITY: Record<Exclude<GitTone, "ignored">, number> = {
  ok: 1,
  warn: 2,
  danger: 3,
};

function toneForCode(code: string): Exclude<GitTone, "ignored"> {
  switch (code) {
    case "A":
    case "?":
      return "ok";
    case "D":
    case "U":
      return "danger";
    default:
      return "warn";
  }
}

function badgeForCode(code: string, kind: WorkspaceStatusFile["kind"]): string {
  if (kind === "unmerged") return "U";
  if (kind === "untracked") return "?";
  if (kind === "renamed" && (code === "R" || code === "C")) return code;
  if (code === "A" || code === "M" || code === "D" || code === "R" || code === "C" || code === "T") {
    return code;
  }
  return "M";
}

function markAncestorDirs(
  dirtyDirs: Map<string, Exclude<GitTone, "ignored">>,
  relPath: string,
  tone: Exclude<GitTone, "ignored">,
): void {
  let dir = parentDir(relPath);
  while (dir) {
    const prev = dirtyDirs.get(dir);
    if (!prev || TONE_PRIORITY[tone] > TONE_PRIORITY[prev]) {
      dirtyDirs.set(dir, tone);
    }
    dir = parentDir(dir);
  }
}

function numstatLookup(list: readonly WorkspaceNumstat[] | undefined): Map<string, WorkspaceNumstat> {
  const map = new Map<string, WorkspaceNumstat>();
  if (!list) return map;
  for (const item of list) {
    map.set(normalizeRelPath(item.path), item);
  }
  return map;
}

/**
 * 将 porcelain v2 状态归类为 冲突 / 暂存 / 未暂存 / 未跟踪 四组，
 * 同时合并 numstat 并计算文件树逐项装饰与折叠目录脏点。
 */
export function classifyGitStatus(
  status: WorkspaceStatus | null | undefined,
  opts?: {
    stagedNumstat?: readonly WorkspaceNumstat[];
    unstagedNumstat?: readonly WorkspaceNumstat[];
  },
): ClassifiedGitStatus {
  const unmerged: ChangeItem[] = [];
  const staged: ChangeItem[] = [];
  const unstaged: ChangeItem[] = [];
  const untracked: ChangeItem[] = [];
  const ignoredPaths = new Set<string>();
  const fileDecorations = new Map<string, FileGitDecoration>();
  const dirtyDirs = new Map<string, Exclude<GitTone, "ignored">>();

  if (!status) {
    return {
      unmerged,
      staged,
      unstaged,
      untracked,
      ignoredPaths,
      fileDecorations,
      dirtyDirs,
      totalChanges: 0,
    };
  }

  const stagedStats = numstatLookup(opts?.stagedNumstat);
  const unstagedStats = numstatLookup(opts?.unstagedNumstat);

  for (const raw of status.files) {
    const p = normalizeRelPath(raw.path);
    if (!p) continue;
    const orig = raw.origPath ? normalizeRelPath(raw.origPath) : undefined;

    if (raw.kind === "ignored") {
      ignoredPaths.add(p);
      fileDecorations.set(p, { badge: "!", tone: "ignored", ignored: true });
      continue;
    }

    if (raw.kind === "untracked") {
      untracked.push({
        path: p,
        section: "untracked",
        badge: "?",
        tone: "ok",
        added: null,
        deleted: null,
      });
      fileDecorations.set(p, { badge: "U", tone: "ok", ignored: false });
      markAncestorDirs(dirtyDirs, p, "ok");
      continue;
    }

    if (raw.kind === "unmerged") {
      unmerged.push({
        path: p,
        section: "unmerged",
        badge: "U",
        tone: "danger",
        added: null,
        deleted: null,
      });
      fileDecorations.set(p, { badge: "!", tone: "danger", ignored: false });
      markAncestorDirs(dirtyDirs, p, "danger");
      continue;
    }

    // changed 或 renamed：同一文件可能同时在暂存区（x）和工作区（y）都有改动
    const hasStaged = raw.x !== "." && raw.x !== " " && raw.x !== "";
    const hasUnstaged = raw.y !== "." && raw.y !== " " && raw.y !== "";
    let bestTone: Exclude<GitTone, "ignored"> | undefined;
    let bestBadge = "M";

    if (hasStaged) {
      const badge = badgeForCode(raw.x, raw.kind);
      const tone = toneForCode(badge);
      const st = stagedStats.get(p);
      staged.push({
        path: p,
        ...(orig ? { origPath: orig } : {}),
        section: "staged",
        badge,
        tone,
        added: st ? st.added : null,
        deleted: st ? st.deleted : null,
      });
      bestTone = tone;
      bestBadge = badge;
    }

    if (hasUnstaged) {
      const badge = badgeForCode(raw.y, raw.kind);
      const tone = toneForCode(badge);
      const st = unstagedStats.get(p);
      unstaged.push({
        path: p,
        ...(orig ? { origPath: orig } : {}),
        section: "unstaged",
        badge,
        tone,
        added: st ? st.added : null,
        deleted: st ? st.deleted : null,
      });
      if (!bestTone || TONE_PRIORITY[tone] > TONE_PRIORITY[bestTone]) {
        bestTone = tone;
        bestBadge = badge;
      }
    }

    if (bestTone) {
      fileDecorations.set(p, { badge: bestBadge, tone: bestTone, ignored: false });
      markAncestorDirs(dirtyDirs, p, bestTone);
    }
  }

  const byPath = (a: ChangeItem, b: ChangeItem) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  unmerged.sort(byPath);
  staged.sort(byPath);
  unstaged.sort(byPath);
  untracked.sort(byPath);

  const uniqueDirtyPaths = new Set<string>();
  for (const list of [unmerged, staged, unstaged, untracked]) {
    for (const item of list) uniqueDirtyPaths.add(item.path);
  }

  return {
    unmerged,
    staged,
    unstaged,
    untracked,
    ignoredPaths,
    fileDecorations,
    dirtyDirs,
    totalChanges: uniqueDirtyPaths.size,
  };
}

export const GIT_STATUS_TOPIC = "git-status";

/** 校验跨页面广播来的 git.status 消息（硬规矩 4：跨进程/跨页数据当 unknown 逐项校验）。 */
export function parseGitStatusMessage(raw: unknown): { project: string; status: WorkspaceStatus } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.project !== "string" || !o.project || !o.status || typeof o.status !== "object") return null;
  const st = o.status as Record<string, unknown>;
  if (!st.branch || typeof st.branch !== "object" || !Array.isArray(st.files)) return null;
  return { project: o.project, status: st as unknown as WorkspaceStatus };
}

/** 提炼分支与上游摘要供顶栏展示。 */
export function summarizeBranch(status: WorkspaceStatus | null | undefined): BranchSummary {
  const b = status?.branch;
  const oid = b?.oid ? b.oid.slice(0, 7) : "";
  if (b?.head) {
    return {
      label: b.head,
      detached: false,
      oid,
      ...(b.upstream ? { upstream: b.upstream } : {}),
      ahead: b.ahead ?? 0,
      behind: b.behind ?? 0,
    };
  }
  return {
    label: oid ? `游离 ${oid}` : "未提交",
    detached: Boolean(oid),
    oid,
    ...(b?.upstream ? { upstream: b.upstream } : {}),
    ahead: b?.ahead ?? 0,
    behind: b?.behind ?? 0,
  };
}
