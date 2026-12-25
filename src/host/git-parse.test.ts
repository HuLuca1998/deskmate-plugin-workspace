import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { wholeRecords } from "./git-run.ts";
import {
  parseLog,
  parseNumstat,
  parseRefs,
  parseStashes,
  parseStatus,
  parseWorktrees,
} from "./git-parse.ts";
import { fixture } from "../../test/workspace-fixture.ts";

const statusArgs = [
  "status",
  "--porcelain=v2",
  "--branch",
  "-z",
  "--untracked-files=all",
];
const refsArgs = [
  "for-each-ref",
  "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:track,nobracket)%00%(HEAD)%1e",
  "refs/heads",
  "refs/remotes",
];
test("git 解析：真实 initial、changed、改名、未跟踪、忽略和 detached", (t) => {
  const f = fixture(t);
  f.init();
  const initial = parseStatus(f.git(...statusArgs));
  assert.equal(initial.branch.head, "main");
  assert.equal(initial.branch.oid, undefined);
  f.write("old name\nfile", "a\n");
  f.write("changed", "before\n");
  f.write(".gitignore", "ignored\n");
  f.commit();
  f.git("mv", "old name\nfile", "new name\nfile");
  f.write("changed", "after\n");
  f.write("untracked", "x");
  f.write("ignored", "x");
  const parsed = parseStatus(f.git(...statusArgs, "--ignored"));
  assert.deepEqual(
    parsed.files.find((x) => x.kind === "renamed"),
    {
      path: "new name\nfile",
      origPath: "old name\nfile",
      x: "R",
      y: ".",
      kind: "renamed",
    },
  );
  assert.equal(parsed.files.find((x) => x.path === "changed")?.y, "M");
  assert.equal(
    parsed.files.find((x) => x.path === "untracked")?.kind,
    "untracked",
  );
  assert.equal(parsed.files.find((x) => x.path === "ignored")?.kind, "ignored");
  f.git("checkout", "--detach", "-q");
  assert.equal(parseStatus(f.git(...statusArgs)).branch.head, undefined);
  assert.deepEqual(
    parseStatus(
      Buffer.from(
        "bad\x001 broken\x002 broken\0old\0u broken\0# branch.ab nonsense\0",
      ),
    ).files,
    [],
  );
});
test("git 解析：真实冲突与分支 ahead behind", (t) => {
  const f = fixture(t);
  f.init();
  f.write("conflict", "base\n");
  f.commit();
  f.git("branch", "side");
  f.write("conflict", "main\n");
  f.commit("主线");
  f.git("checkout", "-q", "side");
  f.write("conflict", "side\n");
  f.commit("旁线");
  assert.throws(() => f.git("merge", "main"));
  const parsed = parseStatus(f.git(...statusArgs));
  assert.deepEqual(
    parsed.files.find((x) => x.path === "conflict"),
    { path: "conflict", x: "U", y: "U", kind: "unmerged" },
  );
  f.git("config", "branch.side.remote", ".");
  f.git("config", "branch.side.merge", "refs/heads/main");
  const branch = parseStatus(f.git(...statusArgs)).branch;
  assert.equal(branch.upstream, "main");
  assert.equal(branch.ahead, 1);
  assert.equal(branch.behind, 1);
});
test("git 解析：真实 log 的父提交、作者、秒时间和 subject", (t) => {
  const f = fixture(t);
  f.init();
  f.write("a", "a");
  f.commit("第一条");
  f.write("a", "b");
  f.commit("第二条");
  const parsed = parseLog(
    f.git("log", "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x1e"),
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.subject, "第二条");
  assert.deepEqual(parsed[0]?.parents, [parsed[1]?.oid]);
  assert.deepEqual(parsed[1]?.parents, []);
  assert.equal(parsed[0]?.author, "t");
  assert.equal(parsed[0]?.email, "t@t");
  assert.ok((parsed[0]?.time ?? 0) > 0);
  assert.deepEqual(parseLog(Buffer.from("bad\x1e")), []);
});
test("git 解析：真实 refs 格式、远程 HEAD 跳过、gone 上游", (t) => {
  const f = fixture(t);
  f.init();
  f.write("a", "a");
  f.commit();
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  f.git("config", "remote.origin.url", "/unused");
  f.git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  f.git("branch", "--set-upstream-to=origin/main", "main");
  let parsed = parseRefs(f.git(...refsArgs));
  assert.equal(parsed.length, 2);
  assert.equal(parsed.find((r) => r.name === "main")?.current, true);
  assert.equal(parsed.find((r) => r.name === "origin/main")?.remote, true);
  f.write("a", "b");
  f.commit();
  parsed = parseRefs(f.git(...refsArgs));
  assert.equal(parsed.find((r) => r.name === "main")?.ahead, 1);
  f.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.equal(
    parseRefs(f.git(...refsArgs)).find((r) => r.name === "main")?.gone,
    true,
  );
  assert.deepEqual(parseRefs(Buffer.from("bad\x1e")), []);
});
test("git 解析：真实 worktree 的链接、detached、locked、prunable 和 bare", (t) => {
  const f = fixture(t);
  const other = fixture(t);
  f.init();
  f.write("a", "a");
  f.commit();
  const linked = path.join(other.root, "linked");
  f.git("worktree", "add", "--detach", linked);
  f.git("worktree", "lock", "--reason", "测试", linked);
  let parsed = parseWorktrees(f.git("worktree", "list", "--porcelain", "-z"));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.branch, "main");
  assert.equal(parsed[1]?.path, linked);
  assert.equal(parsed[1]?.detached, true);
  assert.equal(parsed[1]?.locked, true);
  f.git("worktree", "unlock", linked);
  rmSync(linked, { recursive: true });
  parsed = parseWorktrees(f.git("worktree", "list", "--porcelain", "-z"));
  assert.equal(parsed[1]?.prunable, true);
  const bare = path.join(other.root, "bare");
  f.git("init", "--bare", bare);
  assert.equal(
    parseWorktrees(
      f.git("--git-dir", bare, "worktree", "list", "--porcelain", "-z"),
    )[0]?.bare,
    true,
  );
});
test("git 解析：真实 stash、numstat 改名及二进制文件", (t) => {
  const f = fixture(t);
  f.init();
  f.write("old", "one\ntwo\n");
  f.write("binary", Buffer.from([0, 1, 2]));
  f.commit();
  f.git("mv", "old", "new");
  f.write("binary", Buffer.from([0, 3, 4]));
  f.git("add", ".");
  const numstat = parseNumstat(f.git("diff", "--cached", "--numstat", "-z"));
  assert.deepEqual(
    numstat.find((n) => n.path === "new"),
    { path: "new", origPath: "old", added: 0, deleted: 0 },
  );
  assert.deepEqual(
    numstat.find((n) => n.path === "binary"),
    { path: "binary", added: null, deleted: null },
  );
  f.git("stash", "push", "-m", "保存");
  const stashes = parseStashes(
    f.git("stash", "list", "--format=%gd%x00%H%x00%at%x00%gs%x1e"),
  );
  assert.equal(stashes.length, 1);
  assert.equal(stashes[0]?.ref, "stash@{0}");
  assert.match(stashes[0]?.subject ?? "", /保存/);
  assert.ok((stashes[0]?.time ?? 0) > 0);
  f.write("old", "one\ntwo\nthree\n");
  assert.deepEqual(parseNumstat(f.git("diff", "--numstat", "-z")), [
    { path: "old", added: 1, deleted: 0 },
  ]);
  assert.deepEqual(parseNumstat(Buffer.from("bad\0")), []);
  assert.deepEqual(parseStashes(Buffer.from("bad\x1e")), []);
});

test("numstat 截断后切掉半截记录再解析：不会多出一个半个路径的文件，改名记录切在中间也不出假文件", () => {
  const whole = Buffer.from("1\t0\ta.txt\x002\t1\t\0old.txt\0new.txt\x003\t3\tsrc/long/path.ts\0");
  const parse = (bytes: number) =>
    parseNumstat(wholeRecords({ stdout: whole.subarray(0, bytes), truncated: true }, 0)).map((n) => n.path);
  // 不切直接解析：最后一条是半个路径
  assert.deepEqual(parseNumstat(whole.subarray(0, whole.length - 5)).map((n) => n.path), ["a.txt", "new.txt", "src/long/pat"]);
  assert.deepEqual(parse(whole.length - 5), ["a.txt", "new.txt"]);
  // 切在改名记录的两个路径之间、切在改名记录的计数后面：都不算数
  assert.deepEqual(parse(whole.indexOf("new.txt")), ["a.txt"]);
  assert.deepEqual(parse(whole.indexOf("old.txt")), ["a.txt"]);
});
