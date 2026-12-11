import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { symlinkSync, truncateSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fixture } from "../../test/workspace-fixture.ts";
import type { BackendContext } from "../sdk/deskmate.ts";
import { createWorkspace } from "../sdk/workspace.ts";
import { registerWorkspace } from "./backend.ts";
import { CONTENT_MAX } from "./content.ts";
import type { WatchFactory } from "./watch.ts";

function setup(t: TestContext, projects: BackendContext["projects"], watch?: WatchFactory) {
  const handlers = new Map<string, (params: unknown) => unknown>();
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const messages: { topic: string; data: unknown }[] = [];
  let presence: Parameters<BackendContext["onPresence"]>[0] = () => {};
  let dispose: Parameters<BackendContext["onDispose"]>[0] = () => {};
  const ctx = {
    projects,
    log: () => {},
    handle(method, fn) {
      handlers.set(method, fn);
      return () => { handlers.delete(method); };
    },
    onPresence(fn) {
      presence = fn;
      return () => {};
    },
    onDispose(fn) {
      dispose = fn;
      return () => {};
    },
    async broadcast(topic, data) {
      messages.push({ topic, data });
      for (const fn of listeners.get(topic) ?? []) fn(data);
    },
  } satisfies Pick<BackendContext, "projects" | "log" | "handle" | "onPresence" | "onDispose" | "broadcast">;
  registerWorkspace(ctx, watch);
  t.after(() => dispose());

  const call = async <T>(method: string, params?: unknown): Promise<T> => {
    const handler = handlers.get(method);
    assert.ok(handler, method);
    // runner 和页面间的数据会经 JSON 往返。
    return JSON.parse(JSON.stringify(await handler(params ?? null) ?? null)) as T;
  };
  const api = createWorkspace({
    call,
    onMessage(topic, fn) {
      const set = listeners.get(topic) ?? new Set();
      listeners.set(topic, set);
      set.add(fn);
      return () => { set.delete(fn); };
    },
  });
  return { ...api, call, messages, dispose: () => dispose(), presence: (open: number) => presence({ open, visible: open }) };
}

test("后台文件调用拒绝跨项目根的路径和符号链接，并每次重新解析项目列表", async (t) => {
  const project = fixture(t);
  const outside = fixture(t);
  outside.write("private.txt", "private");
  symlinkSync(outside.root, path.join(project.root, "elsewhere"));
  let entries = [{ id: "p", name: "Demo", path: project.root }];
  const { workspace, git } = setup(t, { list: async () => entries });
  await assert.rejects(workspace.read("p", "../private.txt"), { code: 40005, message: "err.workspace.badPath" });
  await assert.rejects(workspace.read("p", "elsewhere/private.txt"), { code: 40005 });
  await assert.rejects(git.repo("p"), { code: 42205, message: "err.git.notRepo" });
  assert.deepEqual(await workspace.projects(), [{ id: "p", name: "Demo" }]);
  entries = [{ ...entries[0]!, path: outside.root }];
  assert.deepEqual(await workspace.read("p", "private.txt"), { binary: false, size: 7, text: "private", truncated: false });
  entries = [];
  await assert.rejects(workspace.stat("p", ["."]), { code: 40404 });
});

test("workspace.content 超过上限报 41300，上限内的文件生成带 MIME 的 blob URL", async (t) => {
  const f = fixture(t);
  f.write("large.png", "");
  truncateSync(path.join(f.root, "large.png"), CONTENT_MAX + 1);
  f.write("tiny.png", Buffer.from([0, 1, 2, 255]));
  const { workspace } = setup(t, { list: async () => [{ id: "p", name: "Demo", path: f.root }] });
  await assert.rejects(workspace.contentUrl("p", "large.png"), { code: 41300, message: "err.request.tooLarge" });
  const url = await workspace.contentUrl("p", "tiny.png");
  try {
    const res = await fetch(url);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([0, 1, 2, 255]));
  } finally {
    URL.revokeObjectURL(url);
  }
});

class WatchHandle extends EventEmitter {
  closed = false;
  close() { this.closed = true; }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await pause(10);
  assert.ok(check(), "condition did not become true");
}

test("同项目共享监听，最后退订关闭，presence 归零和 dispose 关闭所有项目", async (t) => {
  const first = fixture(t);
  const second = fixture(t);
  const handles: WatchHandle[] = [];
  const { call, messages, presence, dispose } = setup(t, {
    list: async () => [{ id: "p", name: "First", path: first.root }, { id: "q", name: "Second", path: second.root }],
  }, () => {
    const handle = new WatchHandle();
    handles.push(handle);
    return handle;
  });
  presence(2);
  await Promise.all([call("workspace.watch", { project: "p" }), call("workspace.watch", { project: "p" })]);
  await until(() => handles.length >= 1);
  assert.equal(handles.length, 1);
  handles[0]!.emit("change", "change", "a");
  await until(() => messages.length >= 1);
  assert.equal(messages.length, 1);
  assert.match(JSON.stringify(messages[0]), /"topic":"workspace.changed","data":\{"project":"p"/);
  await call("workspace.unwatch", { project: "p" });
  assert.equal(handles[0]!.closed, false);
  await call("workspace.unwatch", { project: "p" });
  assert.equal(handles[0]!.closed, true);
  await Promise.all([call("workspace.watch", { project: "p" }), call("workspace.watch", { project: "q" })]);
  await until(() => handles.length >= 3);
  presence(0);
  assert.ok(handles.every((handle) => handle.closed));
  presence(1);
  await call("workspace.watch", { project: "p" });
  await until(() => handles.length >= 4);
  await dispose();
  assert.ok(handles.every((handle) => handle.closed));
});

test("presence 归零时在途订阅完成也不会重建监听", async (t) => {
  const f = fixture(t);
  let opened = 0;
  type Projects = Awaited<ReturnType<BackendContext["projects"]["list"]>>;
  let resolveProjects!: (projects: Projects) => void;
  const projects = new Promise<Projects>((resolve) => { resolveProjects = resolve; });
  const { call, presence } = setup(t, { list: () => projects }, () => { opened++; return new WatchHandle(); });
  presence(1);
  const waiting = call("workspace.watch", { project: "p", subscription: "page" });
  presence(0);
  resolveProjects([{ id: "p", name: "Demo", path: f.root }]);
  await waiting;
  await pause(200);
  assert.equal(opened, 0);
});

test("推送只执行对应确认计划，计划内的远端变化返回 stale", async (t) => {
  const remote = fixture(t);
  const mine = fixture(t);
  const other = fixture(t);
  remote.git("init", "-q", "--bare", "-b", "main");
  mine.init();
  mine.write("initial", "base");
  mine.commit();
  mine.git("remote", "add", "origin", remote.root);
  mine.git("push", "-u", "origin", "main");
  other.git("clone", "-q", remote.root, ".");
  mine.write("mine", "mine");
  mine.commit("mine");

  const { git } = setup(t, { list: async () => [{ id: "p", name: "Demo", path: mine.root }] });
  const result = await git.pushPreview("p", "main");
  assert.equal(result.status, "preview");
  if (result.status !== "preview") return;
  assert.equal(result.preview.ahead[0]?.subject, "mine");
  const { requestId } = result.preview;
  assert.deepEqual(await git.push("p", { branch: "other", requestId, force: true }), { status: "stale" });
  other.write("remote", "advanced");
  other.commit("advanced");
  other.git("push", "origin", "main");
  const head = remote.git("rev-parse", "main");
  assert.deepEqual(await git.push("p", { branch: "main", requestId, force: true }), { status: "stale" });
  assert.deepEqual(remote.git("rev-parse", "main"), head);
  assert.deepEqual(await git.push("p", { branch: "main", requestId, force: true }), { status: "stale" });
});
