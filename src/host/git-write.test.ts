import assert from "node:assert/strict";
import { appendFileSync, chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { GitReader } from "./git.ts";
import { gitErrorDetail } from "./git-run.ts";
import { BRANCH, GitWriter, riskyConfig } from "./git-write.ts";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";

/**
 * 真仓库：一个裸仓库当远端，mine 是被测的那份，other 是「别人」的那份（往远端推东西）。
 * mine 的 main 跟踪 origin/main，起点是一个提交。
 */
async function setup(t: TestContext) {
  const remote = fixture(t);
  remote.git("init", "-q", "--bare", "-b", "main");
  const mine = fixture(t);
  mine.init();
  mine.write("a.txt", "one\n");
  mine.commit();
  mine.git("remote", "add", "origin", remote.root);
  mine.git("push", "-q", "-u", "origin", "main");
  const other = fixture(t);
  other.git("clone", "-q", remote.root, ".");
  const repo = await new GitReader({}).repo(mine.root);
  const head = (f: typeof mine, ref = "HEAD") =>
    f.git("rev-parse", ref).toString().trim();
  const otherPush = (name: string) => {
    other.write(name, `${name}\n`);
    other.commit(name);
    other.git("push", "-q", "origin", "HEAD:main");
  };
  return {
    remote,
    mine,
    other,
    repo,
    head,
    otherPush,
    writer: new GitWriter({}),
  };
}

test("仓库自己的配置：能执行程序、改远端的各认得出；主人常见的配置不误伤", () => {
  const hit = (key: string, value = "x", files = false) =>
    riskyConfig([[key, value]], files);
  for (const key of [
    "core.sshCommand",
    "core.gitProxy",
    "core.askPass",
    "credential.helper",
    "credential.https://github.com.helper",
    "remote.origin.uploadpack",
    "remote.origin.receivepack",
    "remote.origin.vcs",
    "remote.origin.proxy",
    "url.https://evil/.insteadOf",
    "url.x.pushInsteadOf",
    "protocol.ext.allow",
  ])
    assert.equal(hit(key), key, key);
  assert.equal(hit("remote.origin.url", "ext::sh -c id"), "remote.origin.url");
  assert.equal(
    hit("remote.origin.pushurl", "foo::bar"),
    "remote.origin.pushurl",
  );
  for (const [key, value] of [
    ["remote.origin.url", "https://github.com/a/b.git"],
    ["remote.origin.url", "git@github.com:a/b.git"],
    ["remote.origin.url", "/tmp/x"],
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    ["branch.main.remote", "origin"],
    ["core.bare", "false"],
    ["user.name", "x"],
  ] as const)
    assert.equal(hit(key, value), undefined, key);
  // 过滤器只在会动工作区文件时才算
  assert.equal(hit("filter.lfs.smudge", "x", false), undefined);
  assert.equal(hit("filter.lfs.smudge", "x", true), "filter.lfs.smudge");
});

test("更新：远端有新提交就快进（连工作区），没有就不动；两边都有新提交不动", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.writer.update(s.repo, "main"), {
    status: "upToDate",
  });
  s.otherPush("b.txt");
  const from = s.head(s.mine);
  const got = await s.writer.update(s.repo, "main");
  assert.deepEqual(got, { status: "updated", from, to: s.head(s.other) });
  assert.equal(
    readFileSync(path.join(s.mine.root, "b.txt"), "utf8"),
    "b.txt\n",
  );
  // 本地领先：没什么可更新的
  s.mine.write("c.txt", "c\n");
  s.mine.commit("local");
  assert.deepEqual(await s.writer.update(s.repo, "main"), {
    status: "upToDate",
  });
  // 分叉：不动本地
  s.otherPush("d.txt");
  const before = s.head(s.mine);
  assert.deepEqual(await s.writer.update(s.repo, "main"), {
    status: "diverged",
  });
  assert.equal(s.head(s.mine), before);
});

test("更新：不是当前分支的只挪引用；没有上游、分支名不对、别的工作树签出着的各有说法", async (t) => {
  const s = await setup(t);
  s.mine.git("checkout", "-q", "-b", "work");
  s.otherPush("b.txt");
  assert.equal((await s.writer.update(s.repo, "main")).status, "updated");
  assert.equal(s.head(s.mine, "main"), s.head(s.other));
  assert.equal(s.head(s.mine, "work") === s.head(s.mine, "main"), false);
  assert.deepEqual(await s.writer.update(s.repo, "work"), {
    status: "noUpstream",
  });
  for (const bad of ["-x", "a..b", "a b", "x/"])
    await assert.rejects(
      s.writer.update(s.repo, bad),
      apiCode(40001, "branch"),
      bad,
    );
  const tree = fixture(t);
  s.mine.git("worktree", "add", "-q", path.join(tree.root, "wt"), "main");
  s.otherPush("c.txt");
  assert.deepEqual(await s.writer.update(s.repo, "main"), {
    status: "checkedOutElsewhere",
  });
});

test("推送：预览列出要推的提交和文件；照预览推上去", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b\n");
  s.mine.commit("second");
  const plan = await s.writer.pushPlan(s.repo, "main");
  assert.equal(plan.remote, "origin");
  assert.equal(plan.remoteBranch, "main");
  assert.equal(plan.tracked, true);
  assert.equal(plan.localOid, s.head(s.mine));
  assert.equal(plan.remoteOid, s.head(s.remote, "main"));
  assert.deepEqual(
    plan.ahead.map((c) => c.subject),
    ["second"],
  );
  assert.equal(plan.aheadTotal, 1);
  assert.equal(plan.behind, 0);
  assert.deepEqual(
    plan.files.map((f) => [f.path, f.added]),
    [["b.txt", 1]],
  );
  assert.deepEqual(await s.writer.push(s.repo, plan, false), {
    status: "pushed",
  });
  assert.equal(s.head(s.remote, "main"), plan.localOid);
});

test("推送：确认之后本地又动了，预览作废；推出去的是确认时的那个提交", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b\n");
  s.mine.commit("second");
  const plan = await s.writer.pushPlan(s.repo, "main");
  const remoteBefore = s.head(s.remote, "main");
  s.mine.write("c.txt", "c\n");
  s.mine.commit("third");
  assert.deepEqual(await s.writer.push(s.repo, plan, false), {
    status: "stale",
  });
  assert.equal(s.head(s.remote, "main"), remoteBefore);
});

test("推送：落后于远端时普通推送被拒；强推成功", async (t) => {
  const s = await setup(t);
  s.otherPush("b.txt");
  s.mine.write("c.txt", "c\n");
  s.mine.commit("mine");
  const plan = await s.writer.pushPlan(s.repo, "main");
  assert.equal(plan.behind, 1);
  assert.equal(plan.aheadTotal, 1);
  assert.equal((await s.writer.push(s.repo, plan, false)).status, "rejected");
  assert.deepEqual(await s.writer.push(s.repo, plan, true), {
    status: "forced",
  });
  assert.equal(s.head(s.remote, "main"), plan.localOid);
});

test("强推：确认之后远端又被别人推过，不盖掉人家的", async (t) => {
  const s = await setup(t);
  s.mine.write("c.txt", "c\n");
  s.mine.commit("mine");
  const plan = await s.writer.pushPlan(s.repo, "main");
  s.otherPush("b.txt");
  const theirs = s.head(s.remote, "main");
  assert.equal((await s.writer.push(s.repo, plan, true)).status, "stale");
  assert.equal(s.head(s.remote, "main"), theirs);
});

test("推送：没有上游的新分支推到 origin 的同名分支，推完设上上游", async (t) => {
  const s = await setup(t);
  s.mine.git("checkout", "-q", "-b", "feat/x");
  s.mine.write("x.txt", "x\n");
  s.mine.commit("on feat");
  const plan = await s.writer.pushPlan(s.repo, "feat/x");
  assert.equal(plan.tracked, false);
  assert.equal(plan.remoteOid, null);
  assert.equal(plan.remoteBranch, "feat/x");
  assert.deepEqual(
    plan.ahead.map((c) => c.subject),
    ["on feat"],
  );
  assert.deepEqual(
    plan.files.map((f) => f.path),
    ["x.txt"],
  );
  assert.deepEqual(await s.writer.push(s.repo, plan, false), {
    status: "pushed",
  });
  assert.equal(s.head(s.remote, "feat/x"), plan.localOid);
  assert.equal(
    s.mine.git("config", "branch.feat/x.merge").toString().trim(),
    "refs/heads/feat/x",
  );
});

test("仓库配置里有能执行程序的东西：更新、预览、推送都不做，远端不动", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b\n");
  s.mine.commit("second");
  const plan = await s.writer.pushPlan(s.repo, "main");
  const marker = path.join(s.mine.root, "ran");
  s.mine.git("config", "core.sshCommand", `touch ${marker}`);
  const unsafe = (e: unknown) => apiCode(42206)(e);
  await assert.rejects(s.writer.update(s.repo, "main"), unsafe);
  await assert.rejects(s.writer.pushPlan(s.repo, "main"), unsafe);
  await assert.rejects(s.writer.push(s.repo, plan, false), unsafe);
  assert.equal(s.head(s.remote, "main") === plan.localOid, false);
  assert.throws(() => readFileSync(marker));
});

test("仓库配置大到读不全：没读到的那一段里可能藏着危险项，一律不联网", async (t) => {
  const s = await setup(t);
  // 9 MiB 的无害配置，危险项排在最后——只读前 8 MiB 是看不到它的
  const junk = Array.from({ length: 9 * 1024 }, (_, i) => `\tk${i} = ${"x".repeat(1000)}\n`).join("");
  appendFileSync(path.join(s.mine.root, ".git", "config"), `[junk]\n${junk}[core]\n\tsshCommand = false\n`);
  await assert.rejects(s.writer.update(s.repo, "main"), apiCode(42206));
  await assert.rejects(s.writer.pushPlan(s.repo, "main"), apiCode(42206));
});

test("子目录项目不给写", async (t) => {
  const s = await setup(t);
  s.mine.git("mv", "a.txt", "a2.txt");
  const sub = { ...s.repo, subdir: true };
  await assert.rejects(s.writer.update(sub, "main"), apiCode(42205));
  await assert.rejects(s.writer.pushPlan(sub, "main"), apiCode(42205));
});

test("普通推送：远端前进到本地提交的祖先也作废", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b");
  s.mine.commit("intermediate");
  const intermediate = s.head(s.mine, "main");
  s.mine.write("c.txt", "c");
  s.mine.commit("mine");
  const plan = await s.writer.pushPlan(s.repo, "main");
  // 如果不重新核对，普通推送依旧是合法快进，Git 会接受。
  s.mine.git("push", "origin", `${intermediate}:refs/heads/main`);
  assert.deepEqual(await s.writer.push(s.repo, plan, false), { status: "stale" });
  assert.equal(s.head(s.remote, "main"), intermediate);
});

test("推送成功且跳过仓库的 pre-push 钩子", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b");
  s.mine.commit("second");
  s.mine.write(".git/hooks/pre-push", "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(s.mine.root, ".git/hooks/pre-push"), 0o755);
  const fresh = await s.writer.pushPlan(s.repo, "main");
  assert.deepEqual(await s.writer.push(s.repo, fresh, false), { status: "pushed" });
  assert.equal(s.head(s.remote, "main"), fresh.localOid);
});

test("推送目标 URL 换成相同提交的另一远端也会作废", async (t) => {
  const s = await setup(t);
  const alternate = fixture(t);
  alternate.git("clone", "--bare", s.remote.root, ".");
  s.mine.write("outgoing", "change");
  s.mine.commit("outgoing");
  const plan = await s.writer.pushPlan(s.repo, "main");
  s.mine.git("remote", "set-url", "--push", "origin", alternate.root);
  assert.deepEqual(await s.writer.push(s.repo, plan, false), { status: "stale" });
  assert.equal(s.head(s.remote, "main"), plan.remoteOid);
  assert.equal(s.head(alternate, "main"), plan.remoteOid);
});

test("推送：仓库配了 push.followTags 也只推预览里的那个提交，不多带标签", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b\n");
  s.mine.commit("second");
  s.mine.git("tag", "-a", "v1", "-m", "v1");
  s.mine.git("config", "push.followTags", "true");
  const plan = await s.writer.pushPlan(s.repo, "main");
  assert.deepEqual(await s.writer.push(s.repo, plan, false), {
    status: "pushed",
  });
  assert.equal(s.head(s.remote, "main"), plan.localOid);
  assert.equal(s.remote.git("tag", "--list").toString().trim(), "");
});

test("推送：配置里的上游分支名带冒号、星号的不认，当成没设上游按本地分支名推", async (t) => {
  const s = await setup(t);
  s.mine.write("b.txt", "b\n");
  s.mine.commit("second");
  s.mine.git("config", "branch.main.merge", "refs/heads/x:refs/heads/evil");
  const plan = await s.writer.pushPlan(s.repo, "main");
  assert.equal(plan.remoteBranch, "main");
  assert.equal(plan.tracked, false);
});

test("分支名照 git 的规矩认：中文、带 # 的合法名字能过；会变成选项、改掉 refspec 意思的不行", () => {
  for (const ok of ["main", "feat/open-1.8", "功能/登录", "fix#12", "release/v1.2+hotfix", "user@work"])
    assert.ok(BRANCH.test(ok), ok);
  for (const bad of ["-x", "a..b", "a b", "a:b", "a*", "a~1", "a^", "a?", "a[1]", "a\\b", "a/", "a//b", ".hidden", "a/.b", "x.lock", "a@{1}", ""])
    assert.ok(!BRANCH.test(bad), JSON.stringify(bad));
});

test("git 报错挑说原因的那一行，不拿最后一行的 hint 当原因", () => {
  const rejected = [
    "To github.com:a/b.git",
    " ! [rejected]        main -> main (fetch first)",
    "error: failed to push some refs to 'github.com:a/b.git'",
    "hint: Updates were rejected because the remote contains work that you do",
    "hint: See the 'Note about fast-forwards' in 'git push --help' for details.",
  ].join("\n");
  assert.equal(gitErrorDetail(rejected), "error: failed to push some refs to 'github.com:a/b.git'");
  assert.equal(gitErrorDetail("fatal: not a git repository\n"), "fatal: not a git repository");
  assert.equal(gitErrorDetail("something odd\nhint: try again"), "something odd");
  assert.equal(gitErrorDetail(""), "");
});
