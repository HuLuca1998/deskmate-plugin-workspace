import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspace } from "../sdk/workspace.ts";
import { GitDataStore } from "./git-data-store.ts";

test("推送预览等待确认，取消时释放计划，强推确认携带原请求 ID", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const { git } = createWorkspace({
    async call<T>(method: string, params?: unknown) {
      calls.push({ method, params });
      if (method === "git.pushPreview") return {
        status: "preview", preview: { requestId: "preview", branch: "main" },
      } as T;
      return (method === "git.pushCancel" ? null : { status: "forced" }) as T;
    },
    onMessage: () => () => {},
  });
  const store = new GitDataStore(git, () => "p");
  store.repoInfo = { subdir: false, linked: false };
  const hooks = { onProgress: () => {}, onBusyChange: () => {} };
  const cancelled = await store.runPushBranch("main", hooks, async () => {
    assert.deepEqual(calls.map(({ method }) => method), ["git.pushPreview"]);
    assert.equal(store.writeInFlight, true);
    return "cancel";
  });
  assert.match(cancelled.text, /已取消/);
  assert.deepEqual(calls.pop(), { method: "git.pushCancel", params: { requestId: "preview" } });
  assert.equal(store.writeInFlight, false);
  const forced = await store.runPushBranch("main", hooks, async () => "force");
  assert.match(forced.text, /已强制推送/);
  assert.deepEqual(calls.pop(), {
    method: "git.push", params: { project: "p", branch: "main", force: true, requestId: "preview" },
  });
});
