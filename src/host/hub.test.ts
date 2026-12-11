import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { GitReader } from "./git.ts";
import { fixture } from "../../test/workspace-fixture.ts";
import type { Notice, WatchHandle } from "./watch.ts";
import { WorkspaceHub } from "./hub.ts";

class Handle extends EventEmitter {
  closed = false;
  close() {
    this.closed = true;
  }
}

test("监听零订阅零 git、并发共享、最后退订关闭流、按订阅者和项目停止监听", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a", "one");
  f.commit();
  const handles: Handle[] = [];
  const reader = new GitReader({});
  const repo = t.mock.method(reader, "repo");
  const hub = new WorkspaceHub({
    git: reader,
    root: () => f.root,
    watch: () => {
      const h = new Handle();
      handles.push(h);
      return h as WatchHandle;
    },
  });
  t.after(() => hub.dispose());
  const opened = async (count: number) => {
    for (let n = 0; n < 100 && handles.length < count; n++) await pause(10);
    assert.equal(handles.length, count);
  };
  assert.equal(repo.mock.callCount(), 0);
  assert.equal(handles.length, 0);
  const notices: Notice[] = [];
  const off = hub.subscribe("p", "sample", (n) => notices.push(n));
  const off2 = hub.subscribe("p", "other", () => {});
  await opened(1);
  assert.equal(repo.mock.callCount(), 1);
  handles[0]?.emit("change", "change", "a");
  await pause(130);
  assert.deepEqual(notices[0]?.invalidatedFiles, ["a"]);
  off();
  off();
  assert.equal(handles[0]?.closed, false);
  off2();
  assert.equal(handles[0]?.closed, true);
  hub.subscribe("p", "sample", () => {});
  await opened(2);
  hub.subscribe("q", "sample", () => {});
  await opened(3);
  hub.dropOwner("sample", "p");
  assert.equal(handles[1]?.closed, true);
  assert.equal(handles[2]?.closed, false);
  hub.dropOwner("sample");
  assert.equal(handles[2]?.closed, true);
});

test("查仓库期间退订不建流，非 git 项目仍能订阅文件", async (t) => {
  const f = fixture(t);
  const git = new GitReader({});
  let opened = 0;
  const hub = new WorkspaceHub({
    git,
    root: () => f.root,
    watch: () => {
      opened++;
      return new Handle() as WatchHandle;
    },
  });
  t.after(() => hub.dispose());
  const off = hub.subscribe("p", "sample", () => {});
  off();
  await pause(50);
  assert.equal(opened, 0);
  hub.subscribe("p", "sample", () => {});
  for (let n = 0; n < 100 && !opened; n++) await pause(10);
  assert.equal(opened, 1);
});

test("git 查不成（没装、坏了）不连累文件监听：流照开", async (t) => {
  const f = fixture(t);
  f.init();
  let opened = 0;
  const hub = new WorkspaceHub({
    git: new GitReader({ git: "/nonexistent/git" }),
    root: () => f.root,
    watch: () => {
      opened++;
      return new Handle() as WatchHandle;
    },
  });
  t.after(() => hub.dispose());
  const notices: unknown[] = [];
  hub.subscribe("p", "sample", (n) => notices.push(n));
  for (let n = 0; n < 100 && !opened; n++) await pause(10);
  assert.equal(opened, 1);
  assert.deepEqual(notices, []);
});
