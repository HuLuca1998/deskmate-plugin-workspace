import { agentTools, readViewReport, SessionViewRegistry } from "./core/agent-tools.ts";
import { VIEW_REPORT_TOPIC } from "./core/session-state.ts";
import { registerWorkspace } from "./host/backend.ts";
import type { BackendContext } from "./sdk/deskmate.ts";

/**
 * 后台：给 agent 登记工作台联动工具（Deskmate adr-022 & adr-023）。
 * 按对话 session 分别记录各个视图页面报来的状态，current_view 只回答调用它的那个对话。
 */
export async function activate(ctx: BackendContext): Promise<void> {
  const workspace = registerWorkspace(ctx);
  const registry = new SessionViewRegistry();
  ctx.onMessage(VIEW_REPORT_TOPIC, (data) => {
    registry.update(readViewReport(data));
  });
  ctx.onPresence(({ open }) => { if (open === 0) registry.clear(); });
  ctx.onDispose(() => registry.clear());
  await ctx.tools.register(
    agentTools({
      open: (target, session) => ctx.open(target, session ? { session } : {}),
      exists: (project, path) =>
        workspace.stat(project, [path]).then(
          ([stat]) => (stat ? !("missing" in stat) : undefined),
          () => undefined,
        ),
      view: (session) => registry.get(session),
    }),
  );
}
