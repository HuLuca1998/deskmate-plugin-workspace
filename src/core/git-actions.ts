/**
 * Git 分支右键菜单构建与写操作（update / push）结果文案映射（纯函数，无 DOM 依赖）：
 * - 宿主不到 1.10 或未授予 gitWrite 时，菜单中绝不出现写操作项（不置灰占位）；
 * - 右键多选本地分支时仅提供批量「更新」，「推送…」仅在单选本地分支时出现；
 * - 所有结果与错误（含 40303 gitWrite 未授权、42206 危险仓库配置项）统一译为清晰自然中文。
 */
import type {
  ApiLikeError,
  GitPushResult,
  GitUpdateResult,
  WorkspaceRef,
} from "../sdk/deskmate.ts";
import { formatApiError, shortOid } from "./format.ts";

export type ActionTone = "ok" | "neutral" | "warn" | "danger";

export interface GitActionFeedback {
  tone: ActionTone;
  text: string;
  detail?: string;
}

export type RefContextTarget =
  | { kind: "head"; currentBranch?: string; isViewingForeign: boolean }
  | { kind: "branch"; ref: WorkspaceRef }
  | { kind: "folder"; id: string; expanded: boolean }
  | { kind: "section"; id: string; expanded: boolean }
  | { kind: "worktree"; name: string; canViewHistory: boolean }
  | { kind: "stash"; ref: string; oid: string };

export type RefMenuItem =
  | { kind: "sep" }
  | {
      kind: "action";
      id:
        | "view-history"
        | "return-head"
        | "update-branches"
        | "push-branch"
        | "view-stash"
        | "toggle-node"
        | "expand-all"
        | "collapse-all"
        | "clear-selection";
      label: string;
      hint?: string;
      branches?: string[];
      branch?: string;
    };

export interface BuildRefMenuInput {
  target: RefContextTarget;
  /** 当前多选中的本地分支名列表（当右键落在多选集合内时传入） */
  selectedLocalBranches: readonly string[];
  /** 右键所在行是否处于多选集合中（且总选中项 > 1） */
  inMultiSelection: boolean;
  canBrowseHistory: boolean;
  canWrite: boolean;
  isSubdir: boolean;
}

/** 根据目标行类型、多选态与宿主能力生成右键菜单项（不含任何未实现功能）。 */
export function buildRefContextMenu(input: BuildRefMenuInput): RefMenuItem[] {
  const { target, canBrowseHistory, isSubdir } = input;
  const canWrite = input.canWrite && !isSubdir;
  const items: RefMenuItem[] = [];

  if (target.kind === "folder" || target.kind === "section") {
    items.push(
      { kind: "action", id: "toggle-node", label: target.expanded ? "折叠" : "展开" },
      { kind: "sep" },
      { kind: "action", id: "expand-all", label: "全部展开" },
      { kind: "action", id: "collapse-all", label: "全部折叠" },
    );
    return items;
  }

  if (target.kind === "head") {
    if (canBrowseHistory && target.isViewingForeign) {
      items.push({ kind: "action", id: "return-head", label: "查看当前分支历史" });
    }
    if (canWrite && target.currentBranch) {
      if (items.length > 0) items.push({ kind: "sep" });
      items.push(
        { kind: "action", id: "update-branches", label: "更新", branches: [target.currentBranch] },
        {
          kind: "action",
          id: "push-branch",
          label: "推送…",
          hint: "可在确认框中选强制推送",
          branch: target.currentBranch,
        },
      );
    }
    return items;
  }

  if (target.kind === "worktree") {
    if (canBrowseHistory && target.canViewHistory) {
      items.push({ kind: "action", id: "view-history", label: "查看提交历史" });
    }
    return items;
  }

  if (target.kind === "stash") {
    if (canBrowseHistory) {
      items.push({ kind: "action", id: "view-stash", label: "查看暂存改动文件" });
    }
    return items;
  }

  // 分支行：区分多选态 vs 单行态
  if (input.inMultiSelection) {
    const locals = input.selectedLocalBranches;
    if (canWrite && locals.length > 0) {
      items.push({
        kind: "action",
        id: "update-branches",
        label: locals.length === 1 ? `更新 ${locals[0]}` : `更新选中的 ${locals.length} 个本地分支`,
        branches: [...locals],
      });
      items.push({ kind: "sep" });
    }
    items.push({ kind: "action", id: "clear-selection", label: "取消多选" });
    return items;
  }

  // 单行分支：本地分支可查看历史 + 更新 + 推送…；远程分支仅可查看历史（绝无推送/更新）
  if (canBrowseHistory) {
    items.push({ kind: "action", id: "view-history", label: "查看提交历史" });
  }
  if (!target.ref.remote && canWrite) {
    if (items.length > 0) items.push({ kind: "sep" });
    items.push(
      { kind: "action", id: "update-branches", label: "更新", branches: [target.ref.name] },
      {
        kind: "action",
        id: "push-branch",
        label: "推送…",
        hint: "可在确认框中选强制推送",
        branch: target.ref.name,
      },
    );
  }
  return items;
}

/** 将 ctx.git.update 的返回结果转为自然中文反馈。 */
export function formatUpdateResult(branch: string, res: GitUpdateResult): GitActionFeedback {
  switch (res.status) {
    case "updated":
      return { tone: "ok", text: `${branch}：已更新到 ${shortOid(res.to)}` };
    case "upToDate":
      return { tone: "neutral", text: `${branch}：已经是最新的` };
    case "diverged":
      return {
        tone: "warn",
        text: `${branch}：两边都有新提交，没有动。需要合并或变基，这一版还做不了`,
      };
    case "noUpstream":
      return { tone: "warn", text: `${branch}：没有上游` };
    case "checkedOutElsewhere":
      return { tone: "warn", text: `${branch}：别的工作树正签出着它，没有动` };
  }
}

/** 将 ctx.git.push 的返回结果转为自然中文反馈。 */
export function formatPushResult(branch: string, res: GitPushResult): GitActionFeedback {
  switch (res.status) {
    case "pushed":
      return { tone: "ok", text: `${branch}：已推送` };
    case "forced":
      return { tone: "ok", text: `${branch}：已强制推送` };
    case "cancelled":
      return { tone: "neutral", text: `${branch}：已取消` };
    case "stale":
      return { tone: "warn", text: `${branch}：分支在确认之后变了，再点一次推送` };
    case "upToDate":
      return { tone: "neutral", text: `${branch}：已经是最新的` };
    case "rejected":
      return { tone: "danger", text: `${branch}：远端没收：${res.detail?.trim() || "推送被拒绝"}` };
  }
}

/** 识别 Git 写操作专属错误（40303 gitWrite 未授权、42206 危险仓库配置项）及其他错误。 */
export function formatGitWriteError(branch: string, err: unknown): GitActionFeedback {
  if (err && typeof err === "object") {
    const e = err as ApiLikeError;
    if (e.code === 40303 || e.message === "err.workspace.notGranted") {
      const cap = typeof e.params?.cap === "string" ? e.params.cap : "";
      if (cap === "gitWrite") {
        return {
          tone: "warn",
          text: `${branch}：还没有「Git 写」权限，请在授权卡中同意后再试`,
        };
      }
      return { tone: "warn", text: `${branch}：当前项目尚未授权访问，请先允许权限` };
    }
    if (e.code === 42206 || e.message === "err.git.unsafeConfig") {
      const key = typeof e.params?.key === "string" && e.params.key.trim() ? e.params.key.trim() : "未知配置项";
      return {
        tone: "danger",
        text: `${branch}：仓库配置「${key}」可能执行外部程序，已拒绝。请检查 .git/config 移除该项后再试`,
      };
    }
  }
  return { tone: "danger", text: `${branch}：${formatApiError(err, "操作失败，请稍后重试。")}` };
}

/** 汇总批量更新多个本地分支的最终状态条文案。 */
export function formatBatchUpdateSummary(results: readonly GitActionFeedback[]): GitActionFeedback {
  if (results.length === 0) return { tone: "neutral", text: "没有可更新的本地分支" };
  if (results.length === 1) return results[0]!;
  const okCount = results.filter((r) => r.tone === "ok").length;
  const warnOrErr = results.filter((r) => r.tone === "warn" || r.tone === "danger");
  const tone: ActionTone = results.some((r) => r.tone === "danger")
    ? "danger"
    : warnOrErr.length > 0
      ? "warn"
      : okCount > 0
        ? "ok"
        : "neutral";
  const summary = `已处理 ${results.length} 个分支（更新 ${okCount}，异常 ${warnOrErr.length}）`;
  const detail = results.map((r) => r.text).join(" · ");
  return { tone, text: `${summary}：${detail}` };
}
