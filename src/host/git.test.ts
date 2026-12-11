import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { GitReader, repoView } from "./git.ts";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";

test("GitReader：真实仓库读操作、ref 校验、删除文件 diff", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "before\n");
  f.commit();
  const reader = new GitReader({});
  const r = await reader.repo(f.root);
  assert.equal(r.root, f.root);
  assert.equal(r.toplevel, f.root);
  assert.equal(r.gitDir, path.join(f.root, ".git"));
  assert.equal(r.linked, false);
  assert.equal((await reader.log(r))[0]?.subject, "initial");
  assert.equal((await reader.refs(r))[0]?.name, "main");
  const [tree] = await reader.worktrees(r);
  assert.equal(tree?.name, path.basename(f.root));
  assert.equal(tree?.current, true);
  assert.equal("path" in (tree ?? {}), false);
  assert.deepEqual(repoView(r), { subdir: false, linked: false });
  assert.deepEqual(await reader.stashes(r), []);
  f.write("file", "after\n");
  assert.equal((await reader.status(r)).files[0]?.path, "file");
  assert.equal((await reader.numstat(r))[0]?.added, 1);
  assert.match((await reader.diff(r, "file")).patch, /-before\n\+after/);
  assert.equal((await reader.diff(r, "file", { maxBytes: 5 })).truncated, true);
  f.git("add", ".");
  assert.equal((await reader.numstat(r, { staged: true })).length, 1);
  assert.match(
    (await reader.diff(r, "file", { staged: true })).patch,
    /\+after/,
  );
  rmSync(path.join(f.root, "file"));
  assert.match((await reader.diff(r, "file")).patch, /deleted file/);
  for (const ref of ["-x", "bad ref", "x".repeat(201)])
    await assert.rejects(reader.log(r, { ref }), apiCode(40001, "ref"));
  assert.equal((await reader.log(r, { ref: "HEAD", skip: 1 })).length, 0);
  await assert.rejects(reader.diff(r, "../file"), apiCode(40005));
});
test("GitReader：子目录项目里 status、numstat、diff 的路径都相对项目根，仓库级操作拒绝", async (t) => {
  const f = fixture(t);
  f.init();
  mkdirSync(path.join(f.root, "sub"));
  f.write("outside", "from outside\nline two\nline three\n");
  f.write("sub/inside", "a\n");
  f.commit();
  f.write("outside", "from outside\nline two\nline 3\n");
  f.write("sub/inside", "b\n");
  const reader = new GitReader({});
  const r = await reader.repo(path.join(f.root, "sub"));
  assert.equal(r.subdir, true);
  assert.deepEqual(
    (await reader.status(r)).files.map((x) => x.path),
    ["inside"],
  );
  assert.deepEqual(
    (await reader.numstat(r)).map((x) => x.path),
    ["inside"],
  );
  const diff = await reader.diff(r, "inside");
  assert.match(diff.patch, /^diff --git a\/inside b\/inside\n/);
  assert.doesNotMatch(diff.patch, /outside|sub\//);
  // 暂存区同一个口径；项目里改名的两头都相对项目根
  f.git("mv", "sub/inside", "sub/moved");
  assert.deepEqual(
    (await reader.numstat(r, { staged: true })).map((x) => [
      x.origPath,
      x.path,
    ]),
    [["inside", "moved"]],
  );
  assert.deepEqual(
    (await reader.status(r)).files.map((x) => [x.kind, x.origPath, x.path]),
    [["renamed", "inside", "moved"]],
  );
  // 从项目外面改名进来的：不带外面的路径
  f.git("mv", "outside", "sub/came");
  const came = (await reader.status(r)).files.find((x) => x.path === "came");
  assert.ok(came);
  assert.equal(came.origPath, undefined);
  for (const operation of [
    () => reader.log(r),
    () => reader.refs(r),
    () => reader.worktrees(r),
    () => reader.stashes(r),
  ])
    await assert.rejects(operation, apiCode(42205));
});
test("GitReader：链接工作树 gitDir 与 commonDir 分离，非仓库拒绝", async (t) => {
  const f = fixture(t);
  const other = fixture(t);
  f.init();
  f.write("a", "a");
  f.commit();
  const linked = path.join(other.root, "linked");
  f.git("worktree", "add", "-b", "linked", linked);
  const reader = new GitReader({});
  const r = await reader.repo(linked);
  assert.equal(r.linked, true);
  assert.equal(r.commonDir, path.join(f.root, ".git"));
  assert.notEqual(r.gitDir, r.commonDir);
  assert.equal((await reader.status(r)).branch.head, "linked");
  assert.deepEqual(
    (await reader.worktrees(r)).map((x) => [x.name, x.current, x.branch]),
    [
      [path.basename(f.root), false, "main"],
      ["linked", true, "linked"],
    ],
  );
  await assert.rejects(reader.repo(other.root), apiCode(42205));
});

test("GitReader：子目录单文件 diff 不包含同目录的另一个文件", async (t) => {
  const f = fixture(t);
  f.init();
  mkdirSync(path.join(f.root, "sub"));
  f.write("sub/first", "first-before\n");
  f.write("sub/second", "second-before\n");
  f.commit();
  f.write("sub/first", "first-after\n");
  f.write("sub/second", "second-after\n");
  const reader = new GitReader({});
  const r = await reader.repo(path.join(f.root, "sub"));
  const { patch } = await reader.diff(r, "first");
  assert.match(patch, /first-after/);
  assert.doesNotMatch(patch, /second/);
});

test("提交详情：说明分成第一行和正文；列出包含它的分支，数得出总数", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "one\n");
  f.git("add", ".");
  f.git("commit", "-qm", "subject line\n\nbody line 1\nbody line 2");
  const reader = new GitReader({});
  const r = await reader.repo(f.root);
  const oid = f.git("rev-parse", "HEAD").toString().trim();
  f.git("branch", "feat/a");
  f.write("file", "two\n");
  f.commit("second");
  const first = await reader.commit(r, oid);
  assert.equal(first.subject, "subject line");
  assert.equal(first.body, "body line 1\nbody line 2");
  assert.equal(first.truncated, false);
  assert.deepEqual(first.parents, []);
  assert.deepEqual(first.branches, ["feat/a", "main"]);
  assert.equal(first.branchesTotal, 2);
  // 第二个提交只在 main 里
  const head = f.git("rev-parse", "HEAD").toString().trim();
  const second = await reader.commit(r, head);
  assert.deepEqual([second.branches, second.parents], [["main"], [oid]]);
  for (const bad of ["HEAD", "main", "-x", "abc"])
    await assert.rejects(reader.commit(r, bad), apiCode(40001, "commit"), bad);
  await assert.rejects(
    reader.commit({ ...r, subdir: true }, oid),
    apiCode(42205),
  );
});
