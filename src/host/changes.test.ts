import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";
import { ChangeChecker, HURRY_FACTOR, hurriedGap, MAX_INTEREST, STATUS_MAX_GAP_MS, statusGap } from "./changes.ts";
import { GitReader } from "./git.ts";

/** 一个页面：带着上次的 token 定时来查 */
function viewer(checker: ChangeChecker, root: string, interest: { dirs?: string[]; files?: string[] } = {}) {
  let token: unknown = null;
  return async (more: Record<string, unknown> = {}) => {
    const r = await checker.check("p", root, { token, ...interest, ...more });
    token = r.token;
    return r;
  };
}

/** 文件系统的修改时间有粒度：改之前等一下，免得同一刻改两次看不出来 */
const tick = () => pause(15);

test("第一次只给 token；没变就一直是 null", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  const look = viewer(new ChangeChecker({ git: new GitReader({}) }), f.root, { dirs: [""], files: ["a.txt"] });
  const first = await look();
  assert.equal(first.changed, null);
  assert.ok(first.token);
  assert.equal((await look()).changed, null);
  assert.equal((await look()).changed, null);
});

test("盯着的目录里多了文件、盯着的文件原地改了：报出来，git status 也跟着重查", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  const look = viewer(new ChangeChecker({ git: new GitReader({}) }), f.root, { dirs: [""], files: ["a.txt"] });
  await look();
  await tick();
  f.write("b.txt", "b");
  assert.deepEqual((await look()).changed, { invalidatedDirs: [""], invalidatedFiles: [], git: { worktree: true, shared: false } });
  await tick();
  f.write("a.txt", "changed in place");
  assert.deepEqual((await look()).changed, { invalidatedDirs: [], invalidatedFiles: ["a.txt"], git: { worktree: true, shared: false } });
  assert.equal((await look()).changed, null);
});

test("没盯着的文件原地改了只有 status 看得出：按 status 花的时间隔着查，到点才报", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.write("b.txt", "b");
  f.commit();
  let now = 1_000_000;
  const look = viewer(new ChangeChecker({ git: new GitReader({}), now: () => now }), f.root, { dirs: [] });
  await look();
  await tick();
  writeFileSync(path.join(f.root, "b.txt"), "edited");
  // 时间没走：上一次的 status 还算新，不重跑
  assert.equal((await look()).changed, null);
  now += STATUS_MAX_GAP_MS;
  assert.deepEqual((await look()).changed, { invalidatedDirs: [], invalidatedFiles: [], git: { worktree: true, shared: false } });
  // 已经改过的文件再改一次：status 的输出一样，靠 stat 改动文件看出来
  await tick();
  writeFileSync(path.join(f.root, "b.txt"), "edited again, longer");
  now += STATUS_MAX_GAP_MS;
  assert.equal((await look()).changed?.git.worktree, true);
});

test("提交：本工作树和共用的引用都变；建分支只动共用的", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  const look = viewer(new ChangeChecker({ git: new GitReader({}) }), f.root);
  await look();
  await tick();
  f.write("a.txt", "b");
  f.commit("second");
  assert.deepEqual((await look()).changed?.git, { worktree: true, shared: true });
  await tick();
  f.git("branch", "feature/x");
  assert.deepEqual((await look()).changed?.git, { worktree: false, shared: true });
  await tick();
  f.git("branch", "-D", "feature/x");
  assert.deepEqual((await look()).changed?.git, { worktree: false, shared: true });
});

test("链接工作树：主仓库那边建了分支，这边看得到共用的引用变了", async (t) => {
  const main = fixture(t);
  const other = fixture(t);
  main.init();
  main.write("a.txt", "a");
  main.commit();
  const linked = path.join(other.root, "wt");
  main.git("worktree", "add", "-q", "-b", "side", linked);
  const look = viewer(new ChangeChecker({ git: new GitReader({}) }), linked);
  await look();
  await tick();
  main.git("branch", "another");
  assert.deepEqual((await look()).changed?.git, { worktree: false, shared: true });
});

test("不是仓库也能看目录；路径跳出项目、盯得太多都不收；别的项目的 token 当没有", async (t) => {
  const f = fixture(t);
  f.write("a.txt", "a");
  const checker = new ChangeChecker({ git: new GitReader({}) });
  const look = viewer(checker, f.root, { dirs: [""] });
  await look();
  await tick();
  f.write("b.txt", "b");
  assert.deepEqual((await look()).changed, { invalidatedDirs: [""], invalidatedFiles: [], git: { worktree: false, shared: false } });
  await assert.rejects(checker.check("p", f.root, { dirs: ["../x"] }), apiCode(40005));
  await assert.rejects(checker.check("p", f.root, { files: [1] }), apiCode(40001, "files"));
  await assert.rejects(checker.check("p", f.root, { dirs: Array.from({ length: MAX_INTEREST + 1 }, (_, i) => `d${i}`) }), apiCode(40001, "dirs"));
  const { token } = await checker.check("p", f.root, { dirs: [""] });
  assert.deepEqual(await checker.check("q", f.root, { token, dirs: [""] }).then((r) => [r.changed, r.resync]), [null, true]);
});

test("盯着的文件一直在变：status 贵的仓库不是每次轮询都跑，隔它耗时的几倍；欠着的那一次到点补上", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  // status 每次「花」1 秒（假的表）；数它跑了几次
  let runs = 0;
  let clock = 0;
  class Counting extends GitReader {
    override withSignal(): GitReader { return this; }
    override async status(r: Parameters<GitReader["status"]>[0]) { runs++; clock += 1000; return super.status(r); }
  }
  let now = 1_000_000;
  const look = viewer(new ChangeChecker({ git: new Counting({}), now: () => now, perf: () => clock }), f.root, { files: ["a.txt"] });
  await look();
  assert.equal(runs, 1);
  assert.equal(hurriedGap(1000), 1000 * HURRY_FACTOR);
  assert.ok(hurriedGap(1000) < statusGap(1000));
  // 下一次轮询（1.5 秒后）：文件变了，但离上次 status 还不到 3 秒——文件照报，status 先欠着
  await tick();
  f.write("a.txt", "being written");
  now += 1500;
  const second = await look();
  assert.deepEqual(second.changed?.invalidatedFiles, ["a.txt"]);
  assert.equal(second.changed?.git.worktree, false);
  assert.equal(runs, 1, "还没到点，不跑 status");
  // 再下一次：文件没再变，但欠着一次、也到点了——补上，这才看出工作区变了
  now += 1500;
  const third = await look();
  assert.equal(runs, 2);
  assert.equal(third.changed?.git.worktree, true);
  // 不欠了：之后没变就不再跑
  now += 1500;
  assert.equal((await look()).changed, null);
  assert.equal(runs, 2);
});

test("status 便宜的仓库照旧：盯着的东西一变马上重查；时钟往回拨了也照样到点", async (t) => {
  assert.equal(hurriedGap(20), 0);
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.write("b.txt", "b");
  f.commit();
  let now = 1_000_000;
  let clock = 0;
  let runs = 0;
  class Counting extends GitReader {
    override withSignal(): GitReader { return this; }
    override async status(r: Parameters<GitReader["status"]>[0]) { runs++; clock += 2000; return super.status(r); }
  }
  const look = viewer(new ChangeChecker({ git: new Counting({}), now: () => now, perf: () => clock }), f.root, { dirs: [] });
  await look();
  await tick();
  writeFileSync(path.join(f.root, "b.txt"), "edited in place");
  // 时钟被拨回去一小时：以前差值是负的，要等时钟追上来才会再查
  now -= 3_600_000;
  assert.equal((await look()).changed?.git.worktree, true);
  assert.equal(runs, 2);
});

test("引用目录分层很深也看得出变化（一层一层同时问）", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  for (const name of ["feat/alice/login", "feat/alice/signup", "feat/bob/api/v2", "fix/x"]) f.git("branch", name);
  const look = viewer(new ChangeChecker({ git: new GitReader({}) }), f.root);
  await look();
  assert.equal((await look()).changed, null);
  await tick();
  f.git("branch", "feat/bob/api/v3");
  assert.deepEqual((await look()).changed?.git, { worktree: false, shared: true });
});
