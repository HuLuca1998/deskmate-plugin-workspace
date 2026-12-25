import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

test("看历史：中文、带 # 的分支名认得；HEAD~1、a..b、@{u} 这类写法不收", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "one\n");
  f.commit("first");
  f.git("checkout", "-q", "-b", "功能/登录");
  f.write("file", "two\n");
  f.commit("登录页");
  f.git("branch", "fix#12");
  const reader = new GitReader({});
  const r = await reader.repo(f.root);
  assert.deepEqual((await reader.log(r, { ref: "功能/登录" })).map((c) => c.subject), ["登录页", "first"]);
  assert.equal((await reader.log(r, { ref: "fix#12" })).length, 2);
  assert.equal((await reader.log(r, { ref: "main" })).length, 1);
  const oid = f.git("rev-parse", "main").toString().trim();
  assert.equal((await reader.log(r, { ref: oid }))[0]?.subject, "first");
  for (const ref of ["HEAD~1", "main..功能/登录", "@{u}", "main^", "refs/heads/*", ":/first", ""])
    await assert.rejects(reader.log(r, { ref }), apiCode(40001, "ref"), ref);
});

test("看历史：还没有提交的新仓库回空列表，不当成出错；真的出错照样报", async (t) => {
  const f = fixture(t);
  f.init();
  const reader = new GitReader({});
  const r = await reader.repo(f.root);
  assert.deepEqual(await reader.log(r), []);
  assert.deepEqual(await reader.log(r, { ref: "HEAD" }), []);
  // 不存在的分支不是「空仓库」：照常报错
  await assert.rejects(reader.log(r, { ref: "nope" }), apiCode(50211));
  f.write("file", "one\n");
  f.commit();
  await assert.rejects(reader.log(r, { ref: "nope" }), apiCode(50211));
  assert.equal((await reader.log(r)).length, 1);
});

test("提交详情：分离 HEAD、带 origin/HEAD 的克隆里，所属分支只有真分支", async (t) => {
  const origin = fixture(t);
  origin.init();
  origin.write("file", "one\n");
  origin.commit();
  const f = fixture(t);
  f.git("clone", "-q", origin.root, ".");
  const oid = f.git("rev-parse", "HEAD").toString().trim();
  // 克隆来的仓库有 refs/remotes/origin/HEAD，它的短名是 origin
  assert.match(f.git("for-each-ref", "refs/remotes").toString(), /origin\/HEAD/);
  f.git("checkout", "-q", "--detach");
  const reader = new GitReader({});
  const r = await reader.repo(f.root);
  const detail = await reader.commit(r, oid);
  assert.deepEqual(detail.branches, ["main", "origin/main"]);
  assert.equal(detail.branchesTotal, 2);
});

test("改名的文件：带上改名前的路径，补丁是改名而不是整份新增；看提交时自己找得到改名前的路径", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("old.txt", "line 1\nline 2\nline 3\n");
  f.commit();
  f.git("mv", "old.txt", "new.txt");
  const reader = new GitReader({});
  const r = await reader.repo(f.root);
  // 只按新路径取：git 配不上对，当成新文件
  assert.match((await reader.diff(r, "new.txt", { staged: true })).patch, /new file mode/);
  const staged = await reader.diff(r, "new.txt", { staged: true, origPath: "old.txt" });
  assert.match(staged.patch, /rename from old\.txt\nrename to new\.txt/);
  assert.doesNotMatch(staged.patch, /^[+-]line/m);
  await assert.rejects(reader.diff(r, "new.txt", { staged: true, origPath: "../old.txt" }), apiCode(40005));
  // 提交之后看这次提交：没给改名前的路径也认得出是改名
  f.write("added.txt", "brand new\n");
  f.commit("rename");
  const head = f.git("rev-parse", "HEAD").toString().trim();
  const inCommit = await reader.diff(r, "new.txt", { commit: head });
  assert.match(inCommit.patch, /similarity index 100%/);
  assert.doesNotMatch(inCommit.patch, /^\+line/m);
  // 真的新文件还是新文件
  assert.match((await reader.diff(r, "added.txt", { commit: head })).patch, /new file mode[\s\S]*\+brand new/);
});

test("提交详情：查所属分支这一步失败（超时、分支太多），说明照样给，分支数记成没查出来", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "one\n");
  f.git("add", ".");
  f.git("commit", "-qm", "subject\n\nbody");
  const oid = f.git("rev-parse", "HEAD").toString().trim();
  // 假 git：别的照常，只有 for-each-ref 失败
  const tools = fixture(t);
  const fake = path.join(tools.root, "git");
  writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do [ "$a" = for-each-ref ] && exit 3; done\nexec git "$@"\n');
  chmodSync(fake, 0o755);
  const reader = new GitReader({ git: fake });
  const detail = await reader.commit(await reader.repo(f.root), oid);
  assert.deepEqual([detail.subject, detail.body, detail.branches, detail.branchesTotal], ["subject", "body", [], -1]);
});
