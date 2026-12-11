import assert from "node:assert/strict";
import { test } from "node:test";
import { GitCalls } from "./git-calls.ts";

test("慢 Git 调用只运行一次，轮询可以等待或领取结果", async (t) => {
  const calls = new GitCalls(1);
  t.after(() => calls.dispose());
  let complete!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { complete = resolve; });
  let started = 0;
  const first = await calls.run(() => {
    started++;
    return pending;
  }) as { gitPending: string };
  assert.ok(first.gitPending);
  assert.deepEqual(await calls.poll(first.gitPending), first);
  assert.equal(started, 1);
  complete("complete");
  assert.equal(await calls.poll(first.gitPending), "complete");
  assert.equal(await calls.poll(first.gitPending), undefined);
});
