import assert from "node:assert/strict";
import { chmodSync, existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ApiError } from "./errors.ts";
import { gitEnv, runGit, wholeRecords } from "./git-run.ts";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";

test("git 环境：清除全部 GIT_*，保留普通环境和用户配置", () => {
  const base = {
    PATH: "/bin",
    GIT_DIR: "/wrong",
    GIT_WORK_TREE: "/wrong",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    SSH_ASKPASS: "evil",
  };
  const env = gitEnv(base);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(env.PATH, base.PATH);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.SSH_ASKPASS, "/usr/bin/false");
  assert.equal(base.GIT_DIR, "/wrong");
});
test("git 环境：调用方 GIT_DIR 不得改变项目仓库", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("own", "1");
  f.commit();
  const result = await runGit("query", ["rev-parse", "--show-toplevel"], {
    cwd: f.root,
    env: { ...process.env, GIT_DIR: "/somewhere/else" },
  });
  assert.equal(result.stdout.toString().trim(), f.root);
});
test("git 安全：仓库 fsmonitor 程序不会执行", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "a");
  f.commit();
  const marker = path.join(f.root, "marker");
  f.write("monitor", `#!/bin/sh\ntouch '${marker}'\nprintf 'token\\0'\n`);
  chmodSync(path.join(f.root, "monitor"), 0o755);
  f.git("config", "core.fsmonitor", path.join(f.root, "monitor"));
  await runGit("query", ["status", "--porcelain=v2"], { cwd: f.root });
  assert.equal(existsSync(marker), false, "core.fsmonitor 必须被禁用");
});
test("git 安全：textconv 和 diff.external 不会执行", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "a\n");
  f.write(".gitattributes", "file diff=evil\n");
  f.commit();
  const marker = path.join(f.root, "marker");
  f.write("evil", `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(path.join(f.root, "evil"), 0o755);
  f.git("config", "diff.evil.textconv", path.join(f.root, "evil"));
  f.write("file", "b\n");
  const args = ["diff", "--no-ext-diff", "--no-textconv"];
  assert.match(
    (await runGit("diff", args, { cwd: f.root })).stdout.toString(),
    /-a\n\+b/,
  );
  assert.equal(existsSync(marker), false);
  f.git("config", "diff.external", path.join(f.root, "evil"));
  await runGit("diff", args, { cwd: f.root });
  assert.equal(existsSync(marker), false);
  await assert.rejects(
    runGit("diff", ["diff", "--no-textconv"], { cwd: f.root }),
    /requires/,
  );
  await assert.rejects(
    runGit("diff", ["diff", "--no-ext-diff"], { cwd: f.root }),
    /requires/,
  );
});
test("git 运行：超时、输出截断、stderr 末行和启动失败", async (t) => {
  const f = fixture(t);
  const fake = path.join(f.root, "fake-git");
  const script = (body: string) => {
    f.write("fake-git", `#!/bin/sh\n${body}\n`);
    chmodSync(fake, 0o755);
  };
  script("exec sleep 5");
  await assert.rejects(
    runGit("query", [], { cwd: f.root, git: fake, timeoutMs: 200 }),
    apiCode(50401),
  );
  script("printf '1234567890'");
  const result = await runGit("query", [], {
    cwd: f.root,
    git: fake,
    maxBytes: 5,
  });
  assert.equal(result.stdout.toString(), "12345");
  assert.equal(result.truncated, true);
  script("printf 'first\\nlast detail\\n\\n' >&2; exit 4");
  await assert.rejects(
    runGit("query", [], { cwd: f.root, git: fake }),
    (e) =>
      e instanceof ApiError &&
      e.def.code === 50211 &&
      e.params.detail === "last detail",
  );
  script(`printf '${"x".repeat(20000)}\\n${"y".repeat(300)}\\n' >&2; exit 1`);
  await assert.rejects(
    runGit("query", [], { cwd: f.root, git: fake }),
    (e) => e instanceof ApiError && e.params.detail === "y".repeat(200),
  );
  await assert.rejects(
    runGit("query", [], { cwd: f.root, git: `${fake}-missing` }),
    apiCode(50211),
  );
});
test("git 运行：中止杀掉进程并抛 signal.reason", async (t) => {
  const f = fixture(t);
  f.write("slow", "#!/bin/sh\nexec sleep 5\n");
  chmodSync(path.join(f.root, "slow"), 0o755);
  const c = new AbortController();
  const reason = new Error("停止 git");
  const task = runGit("query", [], {
    cwd: f.root,
    git: path.join(f.root, "slow"),
    signal: c.signal,
  });
  c.abort(reason);
  await assert.rejects(task, (e) => e === reason);
  await assert.rejects(
    runGit("query", [], { cwd: f.root, signal: c.signal }),
    (e) => e === reason,
  );
});

test("git 安全：前缀禁止 log.showSignature，压过仓库设置", async (t) => {
  const f = fixture(t);
  f.init();
  f.git("config", "log.showSignature", "true");
  const fake = path.join(f.root, "args-git");
  f.write("args-git", '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(fake, 0o755);
  const result = await runGit("query", ["log"], { cwd: f.root, git: fake });
  assert.match(result.stdout.toString(), /-c\nlog\.showSignature=false\n/);
  const configured = await runGit(
    "query",
    ["config", "--get", "log.showSignature"],
    { cwd: f.root },
  );
  assert.equal(configured.stdout.toString().trim(), "false");
});
test("git 配置：环境覆盖先清理再注入，支持含点和等号的驱动名", async (t) => {
  const f = fixture(t);
  f.init();
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "filter.a.b=c.clean",
    GIT_CONFIG_VALUE_0: "evil",
    GIT_CONFIG_KEY_1: "unused.key",
    GIT_CONFIG_VALUE_1: "stale",
  };
  const config: [string, string][] = [
    ["filter.a.b=c.clean", ""],
    ["filter.a.b=c.required", "false"],
  ];
  const cleaned = gitEnv(env, config);
  assert.equal(cleaned.GIT_CONFIG_VALUE_0, "");
  assert.equal(cleaned.GIT_CONFIG_COUNT, "2");
  assert.equal(cleaned.GIT_CONFIG_KEY_1, "filter.a.b=c.required");
  const result = await runGit(
    "query",
    ["config", "--null", "--get-regexp", "^filter\\."],
    { cwd: f.root, env, config },
  );
  assert.deepEqual(result.stdout.toString().split("\0").filter(Boolean), [
    "filter.a.b=c.clean\n",
    "filter.a.b=c.required\nfalse",
  ]);
});

test("输出被截断：切掉最后那条半截的记录，没截断原样返回", () => {
  const full = Buffer.from("1\t0\ta.txt\x002\t1\tsrc/b.ts\0");
  assert.equal(wholeRecords({ stdout: full, truncated: false }, 0), full);
  // 截在第二条记录的路径中间：只留第一条
  const cut = full.subarray(0, full.length - 4);
  assert.equal(wholeRecords({ stdout: cut, truncated: true }, 0).toString(), "1\t0\ta.txt\0");
  // 一条完整的都没有
  assert.equal(wholeRecords({ stdout: Buffer.from("1\t0\ta.t"), truncated: true }, 0).length, 0);
});

test("git 环境：消息固定成英文（靠原文认「不是仓库」），字符处理照主人的", () => {
  const env = gitEnv({ PATH: "/bin", LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8", LANGUAGE: "zh_CN:zh" });
  assert.equal(env.LC_MESSAGES, "C");
  assert.equal(env.LC_ALL, undefined, "LC_ALL 会盖住 LC_MESSAGES");
  assert.equal(env.LANGUAGE, undefined, "gettext 先看 LANGUAGE");
  assert.equal(env.LC_CTYPE, "zh_CN.UTF-8");
  assert.equal(env.LANG, "zh_CN.UTF-8");
  // 已经单独设了 LC_CTYPE 的不动
  assert.equal(gitEnv({ LC_ALL: "zh_CN.UTF-8", LC_CTYPE: "en_US.UTF-8" }).LC_CTYPE, "en_US.UTF-8");
  assert.equal(gitEnv({ PATH: "/bin" }).LC_CTYPE, undefined);
});
