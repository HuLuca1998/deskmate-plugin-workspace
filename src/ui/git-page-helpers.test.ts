import assert from "node:assert/strict";
import test from "node:test";
import { registerGitDebugHooks } from "./git-page-helpers.ts";

test("测试用的控制钩子（能直接发起更新、推送）只在本地仿真宿主里挂，正式环境只有只读的采样", () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { connect: g.__DESKMATE_DEV_CONNECT__, metrics: g.__WORKSPACE_METRICS__, ctrl: g.__GIT_TEST_CTRL__ };
  try {
    const hooks = { getMetrics: () => ({ view: "git" }), ctrl: { triggerPush: () => "pushed" } };
    delete g.__DESKMATE_DEV_CONNECT__;
    delete g.__GIT_TEST_CTRL__;
    registerGitDebugHooks(hooks);
    assert.equal(g.__GIT_TEST_CTRL__, undefined, "正式环境里不该有");
    assert.equal(typeof g.__WORKSPACE_METRICS__, "function");
    // 仿真宿主会往页面里放这个函数
    g.__DESKMATE_DEV_CONNECT__ = async () => ({});
    registerGitDebugHooks(hooks);
    assert.equal(g.__GIT_TEST_CTRL__, hooks.ctrl);
  } finally {
    for (const [key, name] of [["connect", "__DESKMATE_DEV_CONNECT__"], ["metrics", "__WORKSPACE_METRICS__"], ["ctrl", "__GIT_TEST_CTRL__"]] as const) {
      if (saved[key] === undefined) delete g[name];
      else g[name] = saved[key];
    }
  }
});
