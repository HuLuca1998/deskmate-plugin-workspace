/**
 * 提交详情正文与所属分支列表纯逻辑（`git.commit` 返回的数据）：
 * - 统一规范正文换行与截断提示；
 * - 按 GoLand 风格规划「在 N 个分支中：a, b, c… 全部显示」的收起/展开切片与超额提示；
 * - 将所属分支名解析为分支树行 ID 与只读历史目标，供点击定位并切换历史。
 */
import type { WorkspaceRef } from "../sdk/deskmate.ts";
import { historyTargetFromRef, type HistoryTarget } from "./branch-history.ts";
import { formatCount } from "./format.ts";
import { HEAD_ROW_ID } from "./ref-tree.ts";

/** 收起状态下默认预览的分支数量（与 GoLand 一行紧凑排版一致）。 */
export const DEFAULT_BRANCH_PREVIEW_LIMIT = 5;

export interface CommitBranchesPlan {
  total: number;
  headerText: string;
  shown: string[];
  canExpand: boolean;
  canCollapse: boolean;
  overflowCount: number;
  overflowNote: string | null;
}

export interface BranchClickResolution {
  ref: WorkspaceRef | null;
  target: HistoryTarget | null;
  rowId: string | null;
}

/** 规范提交正文换行并裁掉末尾空行；全空白时返回空串。 */
export function normalizeCommitBody(raw: string | null | undefined): string {
  if (!raw) return "";
  const unix = raw.replace(/\r\n?/g, "\n").replace(/\n+$/g, "");
  return unix.trim().length === 0 ? "" : unix;
}

/** 生成 GoLand 风格「在 N 个分支中：a, b, c… 全部显示」展示规划。 */
export function planCommitBranchesView(opts: {
  branches: readonly string[];
  branchesTotal: number;
  expanded: boolean;
  previewLimit?: number;
}): CommitBranchesPlan {
  const limit = Math.max(1, Math.floor(opts.previewLimit ?? DEFAULT_BRANCH_PREVIEW_LIMIT));
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of opts.branches) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    list.push(name);
  }
  // 后台没查出来（分支太多、超时，branchesTotal 是 -1）：照实说，不能写成「不在任何分支中」
  if (opts.branchesTotal < 0 && list.length === 0) {
    return {
      total: 0,
      headerText: "所属分支没查出来（分支太多或查询超时）",
      shown: [],
      canExpand: false,
      canCollapse: false,
      overflowCount: 0,
      overflowNote: null,
    };
  }
  const total = Math.max(list.length, Math.max(0, Math.floor(opts.branchesTotal)));
  if (total === 0) {
    return {
      total: 0,
      headerText: "不在任何分支中",
      shown: [],
      canExpand: false,
      canCollapse: false,
      overflowCount: 0,
      overflowNote: null,
    };
  }

  const hasMoreInline = list.length > limit;
  const shown = opts.expanded || !hasMoreInline ? list : list.slice(0, limit);
  const overflowCount = Math.max(0, total - list.length);
  const showOverflow = overflowCount > 0 && (opts.expanded || !hasMoreInline);
  const overflowNote = showOverflow
    ? `仅列出前 ${formatCount(list.length)} 个（共 ${formatCount(total)} 个分支）`
    : null;

  return {
    total,
    headerText: `在 ${formatCount(total)} 个分支中：`,
    shown,
    canExpand: !opts.expanded && hasMoreInline,
    canCollapse: opts.expanded && hasMoreInline,
    overflowCount,
    overflowNote,
  };
}

/** 将提交详情里的分支名（如 HEAD、main、origin/main）解析为分支树定位行 ID 与只读历史目标。 */
export function resolveCommitBranchClick(
  branchName: string,
  refs: readonly WorkspaceRef[],
): BranchClickResolution {
  const clean = branchName.trim();
  if (!clean) return { ref: null, target: null, rowId: null };

  if (clean === "HEAD") {
    const cur = refs.find((r) => !r.remote && r.current) ?? null;
    return {
      ref: cur,
      target: null,
      rowId: cur ? `local:ref:${cur.name}` : HEAD_ROW_ID,
    };
  }

  const normalized = clean.startsWith("remotes/") ? clean.slice("remotes/".length) : clean;
  const hit =
    refs.find((r) => !r.remote && r.name === normalized) ??
    refs.find((r) => r.remote && r.name === normalized) ??
    null;

  if (hit) {
    return {
      ref: hit,
      target: historyTargetFromRef(hit),
      rowId: `${hit.remote ? "remote" : "local"}:ref:${hit.name}`,
    };
  }

  // 分支尚未在 refs 快照中（如刚创建的远程分支）：仍按名称只读切过去查看历史
  const isRemote = clean.startsWith("remotes/");
  return {
    ref: null,
    target: { kind: "branch", ref: normalized, label: normalized, remote: isRemote },
    rowId: null,
  };
}
