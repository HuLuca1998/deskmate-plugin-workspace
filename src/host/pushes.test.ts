import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { PUSH_TIMEOUT_MS } from "../sdk/deskmate.ts";
import { type PushPlan, pushUrlDigest } from "./git-write.ts";
import { PushPlans } from "./pushes.ts";

function cacheDir(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dm-ws-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const plan: PushPlan = {
  branch: "main", remote: "origin", remoteBranch: "main", pushUrl: "https://user:secret-token@example.com/r.git",
  tracked: true, localOid: "a".repeat(40), remoteOid: "b".repeat(40),
  ahead: [{ oid: "a".repeat(40), parents: [], author: "t", email: "t@t", time: 1, subject: "x" }],
  aheadTotal: 1, behind: 0, files: [], filesTotal: 0,
};
const project = { id: "p", name: "Demo" };

test("计划存在缓存目录：新的一份（= 新进程）按编号取得到，只能取一次，令牌不落盘", async (t) => {
  const dir = cacheDir(t);
  const out = await new PushPlans(dir).preview(project, "/repo", plan);
  assert.equal(out.status, "preview");
  if (out.status !== "preview") return;
  const files = readdirSync(path.join(dir, "push-plans"));
  assert.equal(files.length, 1);
  assert.ok(!readFileSync(path.join(dir, "push-plans", files[0] as string), "utf8").includes("secret-token"));
  const taken = await new PushPlans(dir).take(out.preview.requestId, "p", "/repo", "main");
  assert.equal(taken?.pushUrl, pushUrlDigest(plan.pushUrl));
  assert.equal(pushUrlDigest(taken?.pushUrl ?? ""), pushUrlDigest(plan.pushUrl), "摘要再算一次还是它自己");
  assert.equal(await new PushPlans(dir).take(out.preview.requestId, "p", "/repo", "main"), undefined);
});

test("项目、仓库、分支对不上，过期了，编号不像样：都不给", async (t) => {
  const dir = cacheDir(t);
  let now = 1000;
  const plans = new PushPlans(dir, () => now);
  const id = async () => {
    const out = await plans.preview(project, "/repo", plan);
    assert.equal(out.status, "preview");
    return out.status === "preview" ? out.preview.requestId : "";
  };
  assert.equal(await plans.take(await id(), "q", "/repo", "main"), undefined);
  assert.equal(await plans.take(await id(), "p", "/other", "main"), undefined);
  assert.equal(await plans.take(await id(), "p", "/repo", "dev"), undefined);
  const late = await id();
  now += PUSH_TIMEOUT_MS + 1;
  assert.equal(await plans.take(late, "p", "/repo", "main"), undefined);
  assert.equal(await plans.take("../../x", "p", "/repo", "main"), undefined);
  assert.deepEqual(readdirSync(path.join(dir, "push-plans")), [], "取过的不管成不成都删掉");
});

test("已经和远端一样：不出计划", async (t) => {
  const out = await new PushPlans(cacheDir(t)).preview(project, "/repo", { ...plan, aheadTotal: 0, ahead: [] });
  assert.deepEqual(out, { status: "upToDate" });
});

test("同时来的两次确认只有一个取得到计划（连点、两个窗口），不会推两遍", async (t) => {
  const dir = cacheDir(t);
  for (let round = 0; round < 20; round++) {
    const out = await new PushPlans(dir).preview(project, "/repo", plan);
    assert.equal(out.status, "preview");
    if (out.status !== "preview") return;
    const got = await Promise.all(
      Array.from({ length: 4 }, () => new PushPlans(dir).take(out.preview.requestId, "p", "/repo", "main")),
    );
    assert.equal(got.filter(Boolean).length, 1, `第 ${round} 轮`);
  }
  assert.deepEqual(readdirSync(path.join(dir, "push-plans")), [], "取过的不留文件");
});

test("存盘的计划缺项、类型不对（旧版本写的、被截断的）：不给", async (t) => {
  const dir = cacheDir(t);
  const out = await new PushPlans(dir).preview(project, "/repo", plan);
  assert.equal(out.status, "preview");
  if (out.status !== "preview") return;
  const file = path.join(dir, "push-plans", `${out.preview.requestId}.json`);
  const good = JSON.parse(readFileSync(file, "utf8")) as { plan: Record<string, unknown> };
  const broken: Record<string, unknown>[] = [
    { ...good.plan, remote: undefined },
    { ...good.plan, remoteBranch: 7 },
    { ...good.plan, localOid: null },
    { ...good.plan, remoteOid: 0 },
    { ...good.plan, tracked: "yes" },
  ];
  for (const bad of broken) {
    writeFileSync(file, JSON.stringify({ ...good, plan: bad }));
    assert.equal(await new PushPlans(dir).take(out.preview.requestId, "p", "/repo", "main"), undefined, JSON.stringify(bad));
  }
  // 完整的照给；预览用的提交、文件列表不带回来
  writeFileSync(file, JSON.stringify(good));
  const taken = await new PushPlans(dir).take(out.preview.requestId, "p", "/repo", "main");
  assert.equal(taken?.localOid, plan.localOid);
  assert.deepEqual([taken?.ahead, taken?.files], [[], []]);
});
