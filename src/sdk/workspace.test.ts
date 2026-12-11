import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspace } from "./workspace.ts";

test("页面还原 call 的工作区错误码、消息和参数", async () => {
  const original = { code: 50211, message: "err.git.failed", params: { detail: "bad revision" } };
  const { git } = createWorkspace({
    async call<T>(method: string, params: unknown) {
      assert.equal(method, "git.status");
      assert.deepEqual(params, { project: "p" });
      return { workspaceError: original } as T;
    },
    onMessage: () => () => {},
  });
  await assert.rejects(git.status("p"), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, original.message);
    assert.equal("code" in error && error.code, original.code);
    assert.deepEqual("params" in error && error.params, original.params);
    return true;
  });
});

test("页面只提交一次推送，长操作通过轮询取回原结果", async () => {
  const calls: string[] = [];
  const { git } = createWorkspace({
    async call<T>(method: string, params: unknown) {
      calls.push(method);
      if (method === "git.push") {
        assert.deepEqual(params, { project: "p", branch: "main", force: true, requestId: "preview" });
        return { gitPending: "job" } as T;
      }
      assert.deepEqual(params, { id: "job" });
      return (calls.length === 2 ? { gitPending: "job" } : { status: "forced" }) as T;
    },
    onMessage: () => () => {},
  });
  assert.deepEqual(await git.push("p", { branch: "main", force: true, requestId: "preview" }), { status: "forced" });
  assert.deepEqual(calls, ["git.push", "git.poll", "git.poll"]);
});

test("页面先登记，再退订在途 watch，且只接收匹配项目的通知", async () => {
  const calls: string[] = [];
  let registered!: (value: null) => void;
  const pending = new Promise<null>((resolve) => { registered = resolve; });
  let notify: (data: unknown) => void = () => {};
  let notices = 0;
  let removed = false;
  const { workspace } = createWorkspace({
    async call<T>(method: string) {
      calls.push(method);
      return (method === "workspace.watch" ? await pending : null) as T;
    },
    onMessage(topic, fn) {
      assert.equal(topic, "workspace.changed");
      notify = fn;
      return () => { removed = true; };
    },
  });
  const off = workspace.watch("p", () => { notices++; });
  notify({ project: "q" });
  notify({ project: "p" });
  off();
  notify({ project: "p" });
  assert.equal(notices, 1);
  assert.equal(removed, true);
  assert.deepEqual(calls, ["workspace.watch"]);
  registered(null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["workspace.watch", "workspace.unwatch"]);
});
