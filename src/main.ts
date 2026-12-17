import { agentTools, pickView, readViewState, TOOL_SPECS, VIEW_IDS, viewKey, type ToolHost, type ViewState } from "./core/agent-tools.ts";
import type { SessionViewId } from "./core/session-state.ts";
import * as access from "./host/access.ts";
import { findProject, workspaceCommands } from "./host/backend.ts";
import { realRoot } from "./host/paths.ts";
import type { Command, CommandContext, ToolCallInfo } from "./sdk/deskmate.ts";

/**
 * 插件接口 3.0（Deskmate adr-034）：main 导出一组命令，宿主有调用时才起进程、闲 30 秒就退。
 * - 页面的 ctx.call 跑 workspace.* / git.* 命令（host/backend.ts）；
 * - 给 agent 的四个工具写在清单的 tools 里，被调时跑同名命令：open_file、show_changes、show_commit、current_view。
 * current_view 读各视图页面经 ctx.session.set 按对话报给宿主的状态，只回答调用方这个对话。
 */

/** 宿主带来的工具来处 → 工具要的对话和项目；不是从对话里调的就没有 */
function callInfo(ctx: Pick<CommandContext, "origin">): ToolCallInfo {
  const o = ctx.origin;
  return typeof o?.session === "string" && o.session && typeof o.project === "string" && o.project
    ? { origin: { session: o.session, project: o.project } }
    : {};
}

function toolHost(ctx: CommandContext): ToolHost {
  return {
    open: (target, session) => ctx.open(target, session ? { session } : {}),
    exists: async (project, path) => {
      try {
        const [stat] = await access.stat(await realRoot((await findProject(ctx, project)).path), [path]);
        return stat ? !("missing" in stat) : undefined;
      } catch {
        return undefined;
      }
    },
    view: async (session) => {
      const views: Partial<Record<SessionViewId, ViewState>> = {};
      await Promise.all(
        VIEW_IDS.map(async (id) => {
          const v = readViewState(await ctx.session.get(viewKey(id), session).catch(() => null), session, id);
          if (v) views[id] = v;
        }),
      );
      return pickView(views);
    },
  };
}

const tools: Record<string, Command> = Object.fromEntries(
  TOOL_SPECS.map(({ name }) => [
    name,
    (params: unknown, ctx: CommandContext) => {
      const tool = agentTools(toolHost(ctx)).find((t) => t.name === name);
      const args = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
      return tool?.run(args, callInfo(ctx));
    },
  ]),
);

export const commands: Record<string, Command> = { ...workspaceCommands(), ...tools };
