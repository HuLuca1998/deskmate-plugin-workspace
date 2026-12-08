import { agentTools, readView, type ViewState } from "./core/agent-tools.ts";
import type { PluginContext } from "./sdk/deskmate.ts";

/**
 * 后台：给 agent 登记工具（Deskmate adr-022 §4）。页面开着时把「主人正在看什么」报过来（主题 view），
 * 页面全关了就清掉：current_view 不拿过期的状态骗模型。
 */
export async function activate(ctx: PluginContext): Promise<void> {
  let view: ViewState | undefined;
  ctx.onMessage("view", (data) => {
    view = readView(data);
  });
  await ctx.tools.register(
    agentTools({
      open: (target, session) => ctx.open(target, session ? { session } : {}),
      exists: (project, path) =>
        ctx.workspace.stat(project, [path]).then(
          ([stat]) => (stat ? !("missing" in stat) : undefined),
          () => undefined,
        ),
      view: () => view,
    }),
  );
}
