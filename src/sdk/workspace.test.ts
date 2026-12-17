import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { WorkspaceInvalidation } from "./deskmate.ts";
import { createWorkspace } from "./workspace.ts";

test("页面还原 call 的工作区错误码、消息和参数", async () => {
  const original = { code: 50211, message: "err.git.failed", params: { detail: "bad revision" } };
  const { git } = createWorkspace({
    async call<T>(method: string, params: unknown) {
      assert.equal(method, "git.status");
      assert.deepEqual(params, { project: "p" });
      return { workspaceError: original } as T;
    },
  });
  await assert.rejects(git.status("p"), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, original.message);
    assert.equal("code" in error && error.code, original.code);
    assert.deepEqual("params" in error && error.params, original.params);
    return true;
  });
});

test("推送是一条长命令：只调一次 git.push，等它做完拿结果，不再轮询", async () => {
  const calls: string[] = [];
  const { git } = createWorkspace({
    async call<T>(method: string, params: unknown) {
      calls.push(method);
      assert.deepEqual(params, { project: "p", branch: "main", force: true, requestId: "preview" });
      await pause(30);
      return { status: "forced" } as T;
    },
  });
  assert.deepEqual(await git.push("p", { branch: "main", force: true, requestId: "preview" }), { status: "forced" });
  assert.deepEqual(calls, ["git.push"]);
});

test("watch 定时问 workspace.changes：带回上次的 token、每次现取要盯的，先补 resync，只在变了时回调，退订就停", async () => {
  const sent: Record<string, unknown>[] = [];
  const answers: unknown[] = [
    { token: "t1", changed: null },
    { token: "t2", changed: null },
    { token: "t3", changed: { invalidatedDirs: ["src"], invalidatedFiles: [], git: { worktree: true, shared: false } } },
    { workspaceError: { code: 40404, message: "err.chat.projectNotFound", params: {} } },
  ];
  const { workspace } = createWorkspace({
    async call<T>(method: string, params: unknown) {
      assert.equal(method, "workspace.changes");
      sent.push(params as Record<string, unknown>);
      return (answers.shift() ?? { token: "tn", changed: null, resync: true }) as T;
    },
  });
  const notices: WorkspaceInvalidation[] = [];
  let dirs = ["", "src"];
  const off = workspace.watch("p", (n) => notices.push(n), { intervalMs: 5, interest: () => ({ dirs }) });
  for (let i = 0; i < 100 && sent.length < 3; i++) await pause(5);
  dirs = [""];
  for (let i = 0; i < 100 && notices.length < 2; i++) await pause(5);
  off();
  const count = sent.length;
  await pause(40);
  assert.equal(sent.length, count, "退订以后不再问");
  assert.deepEqual(sent.slice(0, 3).map((p) => p.token), [null, "t1", "t2"]);
  assert.deepEqual(sent[0]?.dirs, ["", "src"]);
  assert.equal(notices[0]?.resyncRequired, true);
  assert.deepEqual([notices[0]?.epoch, notices[0]?.seq], [0, 0], "第一次的 resync 和原来登记监听后的那次一样（页面刚加载完会跳过它）");
  assert.deepEqual(notices[1], {
    project: "p", epoch: 1, seq: 1, dirsOnly: false, resyncRequired: false,
    invalidatedDirs: ["src"], invalidatedFiles: [], git: { worktree: true, shared: false },
  });
  assert.equal(notices.length, 2, "出错那次不回调");
});
