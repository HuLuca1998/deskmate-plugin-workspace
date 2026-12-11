import assert from "node:assert/strict";
import { watch } from "node:fs";
import { EventEmitter } from "node:events";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GitReader } from "./git.ts";
import { fixture } from "../../test/workspace-fixture.ts";
import type { Notice, ProjectWatchOptions } from "./watch.ts";
import { ProjectWatch } from "./watch.ts";

class FakeStream extends EventEmitter {
  closed = false;
  close() {
    this.closed = true;
  }
  change(name: string | Buffer | null) {
    this.emit("change", "rename", name);
  }
}
function fakeWatch(
  t: Parameters<typeof fixture>[0],
  options: Partial<ProjectWatchOptions> = {},
) {
  const opened: { root: string; stream: FakeStream }[] = [];
  const watcher = new ProjectWatch({
    root: "/project",
    gitDir: "/project/.git",
    commonDir: "/project/.git",
    batchMs: 5,
    ...options,
    watch: (root, opts) => {
      assert.equal(opts.recursive, true);
      const stream = new FakeStream();
      opened.push({ root, stream });
      return stream;
    },
  });
  t.after(() => watcher.dispose());
  const notices: Notice[] = [];
  return {
    watcher,
    opened,
    notices,
    subscribe: () => watcher.subscribe((n) => notices.push(n)),
  };
}
const batch = () => delay(15);

test("监听：懒启动、独立订阅、最后退订立刻关闭", async (t) => {
  const f = fakeWatch(t);
  assert.equal(f.opened.length, 0);
  const fn = (n: Notice) => f.notices.push(n);
  const off = f.watcher.subscribe(fn);
  const off2 = f.watcher.subscribe(fn);
  assert.equal(f.opened.length, 1);
  f.opened[0]?.stream.change("file");
  await batch();
  assert.equal(f.notices.length, 2);
  off();
  assert.equal(f.opened[0]?.stream.closed, false);
  off2();
  assert.equal(f.opened[0]?.stream.closed, true);
  f.opened[0]?.stream.change("late");
  await batch();
  assert.equal(f.notices.length, 2);
  const off3 = f.subscribe();
  assert.equal(f.opened.length, 2);
  off3();
});
test("监听：普通文件合批去重、父目录、默认忽略的目录在哪一层都丢", async (t) => {
  const f = fakeWatch(t);
  f.subscribe();
  const s = f.opened[0]?.stream;
  assert.ok(s);
  for (const name of [
    "a/file",
    "a/file",
    "rootfile",
    "node_modules/x",
    "dist/x",
    ".cache/x",
    "a/node_modules/drop",
    "packages/x/build/out.js",
    "a/node_modules_not/keep",
  ])
    s.change(name);
  assert.equal(f.notices.length, 0);
  await batch();
  assert.equal(f.notices.length, 1);
  assert.deepEqual(f.notices[0]?.invalidatedFiles, [
    "a/file",
    "rootfile",
    "a/node_modules_not/keep",
  ]);
  assert.deepEqual(f.notices[0]?.invalidatedDirs, [
    "a",
    "",
    "a/node_modules_not",
  ]);
  assert.deepEqual(f.notices[0]?.git, { worktree: true, shared: false });
  assert.equal(f.notices[0]?.dirsOnly, false);
});
test("监听：自定义忽略、超过 200 文件退为仅目录", async (t) => {
  const f = fakeWatch(t, { ignore: ["custom"] });
  f.subscribe();
  const s = f.opened[0]?.stream;
  assert.ok(s);
  s.change("custom/no");
  s.change("node_modules/yes");
  await batch();
  assert.deepEqual(f.notices[0]?.invalidatedFiles, ["node_modules/yes"]);
  for (let i = 0; i < 200; i++) s.change(`dir/${i}`);
  await batch();
  assert.equal(f.notices[1]?.invalidatedFiles.length, 200);
  assert.equal(f.notices[1]?.dirsOnly, false);
  for (let i = 0; i < 202; i++) s.change(`dir/${i}`);
  await batch();
  assert.deepEqual(f.notices[2]?.invalidatedFiles, []);
  assert.equal(f.notices[2]?.dirsOnly, true);
  assert.deepEqual(f.notices[2]?.invalidatedDirs, ["dir"]);
});
test("监听：git objects、logs、锁和临时文件全部丢弃", async (t) => {
  const f = fakeWatch(t);
  f.subscribe();
  const s = f.opened[0]?.stream;
  assert.ok(s);
  for (const name of [
    ".git/objects/aa/bb",
    ".git/logs/HEAD",
    ".git/refs/heads/main.lock",
    ".git/refs/heads/main.new",
    ".git/tmp_obj_123",
    ".git/refs/tmp_obj_abc",
    ".git/objects",
    ".git/worktrees/other/HEAD",
  ])
    s.change(name);
  await batch();
  assert.equal(f.notices.length, 0, "objects 等噪声不能触发刷新");
  s.change(".git/index");
  s.change(".git/HEAD");
  s.change(".git/MERGE_HEAD");
  s.change(".git/FETCH_HEAD");
  s.change(".git/ORIG_HEAD");
  await batch();
  assert.deepEqual(f.notices[0]?.git, { worktree: true, shared: false });
  assert.deepEqual(f.notices[0]?.invalidatedFiles, []);
});
test("监听：共享 refs 与 packed-refs 分派，不混入文件失效", async (t) => {
  const f = fakeWatch(t);
  f.subscribe();
  const s = f.opened[0]?.stream;
  assert.ok(s);
  s.change(".git/refs/heads/foo");
  s.change(".git/refs/stash");
  s.change(".git/packed-refs");
  await batch();
  assert.deepEqual(f.notices[0]?.git, { worktree: false, shared: true });
  assert.deepEqual(f.notices[0]?.invalidatedDirs, []);
});
test("监听：链接工作树只开根和共用流，忽略别的工作树", async (t) => {
  const f = fakeWatch(t, {
    root: "/linked",
    gitDir: "/main/.git/worktrees/ours",
    commonDir: "/main/.git",
  });
  f.subscribe();
  assert.deepEqual(
    f.opened.map((s) => s.root),
    ["/linked", "/main/.git"],
  );
  const shared = f.opened[1]?.stream;
  assert.ok(shared);
  shared.change("worktrees/other/HEAD");
  shared.change("worktrees/other/index");
  shared.change("objects/aa/hash");
  shared.change("HEAD");
  await batch();
  assert.equal(f.notices.length, 0);
  shared.change("worktrees/ours/HEAD");
  shared.change("worktrees/ours/index");
  await batch();
  assert.deepEqual(f.notices[0]?.git, { worktree: true, shared: false });
  shared.change(Buffer.from("refs/remotes/origin/main"));
  await batch();
  assert.equal(f.notices[1]?.git.shared, true);
  const defensive = fakeWatch(t, {
    gitDir: "/separate/git",
    commonDir: "/separate/common",
  });
  defensive.subscribe();
  assert.equal(defensive.opened.length, 3);
});
test("监听：null 文件名全量失效、seq 递增", async (t) => {
  const f = fakeWatch(t);
  f.subscribe();
  const s = f.opened[0]?.stream;
  assert.ok(s);
  for (let i = 0; i < 3; i++) {
    s.change(i === 0 ? null : `file${i}`);
    await batch();
  }
  assert.equal(f.notices[0]?.resyncRequired, true);
  assert.deepEqual(
    f.notices.map((n) => n.seq),
    [1, 2, 3],
  );
});
test("监听：流出错全关重开、epoch 递增并发 resync", async (t) => {
  const f = fakeWatch(t, {
    root: "/linked",
    commonDir: "/main/.git",
    gitDir: "/main/.git/worktrees/ours",
  });
  f.subscribe();
  f.opened[0]?.stream.change("pending");
  f.opened[1]?.stream.emit("error", new Error("断流"));
  assert.equal(f.opened.length, 4);
  assert.ok(f.opened.slice(0, 2).every((s) => s.stream.closed));
  assert.equal(f.notices[0]?.epoch, 1);
  assert.equal(f.notices[0]?.resyncRequired, true);
  assert.deepEqual(f.notices[0]?.invalidatedFiles, []);
  f.opened[2]?.stream.change("after");
  await batch();
  assert.equal(f.notices[1]?.epoch, 1);
  assert.equal(f.notices[1]?.seq, 2);
  f.watcher.dispose();
  assert.ok(f.opened.every((s) => s.stream.closed));
});

async function noticeAfter(
  w: ProjectWatch,
  action: () => void,
  predicate: (n: Notice) => boolean,
): Promise<Notice> {
  let off = () => {};
  let retry: ReturnType<typeof setInterval> | undefined;
  try {
    return await new Promise<Notice>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("5 秒内没收到预期 Notice")),
        5000,
      );
      off = w.subscribe((n) => {
        if (predicate(n)) {
          clearTimeout(timer);
          resolve(n);
        }
      });
      const perform = () => {
        try {
          action();
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      };
      // FSEvents 没有 ready 事件；持续触发真实操作直到观察到通知，避免建流窗口丢掉唯一事件。
      retry = setInterval(perform, 100);
      perform();
    });
  } finally {
    clearInterval(retry);
    off();
  }
}
// 某些运行环境（如 macOS 沙箱）禁止原生文件事件。只跳过系统明确拒绝建流的两条测试。
async function nativeWatchAvailable(t: TestContext, root: string): Promise<boolean> {
  let handle: ReturnType<typeof watch> | undefined;
  try {
    const failure = new Promise<Error | null>((resolve, reject) => {
      handle = watch(root, { recursive: true });
      handle.once("error", resolve);
      void delay(100).then(() => resolve(null), reject);
    });
    const error = await failure;
    if (error) throw error;
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EMFILE" && code !== "EPERM" && code !== "ENOSYS") throw error;
    t.skip(`原生 fs.watch 不可用（${code}）`);
    return false;
  } finally {
    handle?.close();
  }
}
test("监听真通路：临时目录写文件收到 Notice", { timeout: 7000 }, async (t) => {
  const f = fixture(t);
  if (!await nativeWatchAvailable(t, f.root)) return;
  const w = new ProjectWatch({ root: f.root, batchMs: 20 });
  t.after(() => w.dispose());
  const n = await noticeAfter(
    w,
    () => f.write("actual", "hello"),
    (n) => n.invalidatedFiles.includes("actual"),
  );
  assert.equal(n.git.worktree, true);
  assert.ok(n.invalidatedDirs.includes(""));
});
test("监听真通路：主仓库建分支传到链接工作树，共用流捕获本树提交", {
  timeout: 15000,
}, async (t) => {
  const f = fixture(t);
  if (!await nativeWatchAvailable(t, f.root)) return;
  const other = fixture(t);
  f.init();
  f.write("a", "initial");
  f.commit();
  const linked = path.join(other.root, "linked");
  f.git("worktree", "add", "-b", "linked", linked);
  const r = await new GitReader({}).repo(linked);
  const w = new ProjectWatch({
    root: r.root,
    gitDir: r.gitDir,
    commonDir: r.commonDir,
    batchMs: 20,
  });
  t.after(() => w.dispose());
  const keep = w.subscribe(() => {});
  t.after(keep);
  let branch = 0;
  await noticeAfter(
    w,
    () => {
      f.git("branch", `foo${branch++}`);
    },
    (n) => n.git.shared,
  );
  // 空提交不改工作区文件，worktree 失效必须来自 git 元数据流。
  const n = await noticeAfter(
    w,
    () => {
      f.git("-C", linked, "commit", "--allow-empty", "-qm", "链接工作树提交");
    },
    (n) => n.git.worktree,
  );
  assert.deepEqual(n.invalidatedFiles, []);
});

test("监听：名字像 objects、logs、.new 的分支照样算分支变了；真的 objects、logs、锁文件才丢", async (t) => {
  const f = fakeWatch(t);
  f.subscribe();
  const s = f.opened[0]?.stream;
  assert.ok(s);
  for (const name of [
    ".git/objects/ab/cdef",
    ".git/logs/HEAD",
    ".git/index.lock",
    ".git/refs/heads/main.lock",
    ".git/worktrees/w1/logs/HEAD",
  ])
    s.change(name);
  await batch();
  assert.equal(f.notices.length, 0);
  for (const name of [
    ".git/refs/heads/fix/objects",
    ".git/refs/heads/logs",
    ".git/refs/heads/x.new/y",
  ]) {
    s.change(name);
    await batch();
    assert.deepEqual(
      f.notices.pop()?.git,
      { worktree: false, shared: true },
      name,
    );
  }
});
