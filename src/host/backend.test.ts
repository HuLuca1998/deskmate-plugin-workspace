import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fixture } from "../../test/workspace-fixture.ts";
import type { WorkspaceInvalidation } from "../sdk/deskmate.ts";
import { createWorkspace } from "../sdk/workspace.ts";
import { type WorkspaceContext, workspaceCommands } from "./backend.ts";
import { CONTENT_MAX } from "./content.ts";
import { GitReader } from "./git.ts";

type Projects = Awaited<ReturnType<WorkspaceContext["projects"]["list"]>>;

/**
 * 插件接口 3.0：每次调用都可能落在新进程里。fresh() 换一份新的命令表（= 新进程，内存里的缓存全没了），
 * 两份共用同一个缓存目录（= 宿主给的 ctx.cacheDir）。
 */
function setup(t: TestContext, projects: WorkspaceContext["projects"]) {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "dm-ws-cache-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const ctx: WorkspaceContext = { projects, log: () => {}, signal: new AbortController().signal, cacheDir };
  let commands = workspaceCommands();
  const call = async <T>(method: string, params?: unknown): Promise<T> => {
    const command = commands[method];
    assert.ok(command, method);
    // 命令和页面间的数据会经 JSON 往返。
    return JSON.parse(JSON.stringify((await command(params ?? null, ctx)) ?? null)) as T;
  };
  const api = createWorkspace({ call });
  return { ...api, call, cacheDir, fresh: () => { commands = workspaceCommands(); } };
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

test("workspace.read：不是 UTF-8 的文件带上用了哪种编码，UTF-8 的不带这个字段", async (t) => {
  const f = fixture(t);
  f.write("gbk.txt", Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
  f.write("utf8.txt", "中文");
  const { workspace } = setup(t, { list: async () => [{ id: "p", name: "Demo", path: f.root }] });
  assert.deepEqual(await workspace.read("p", "gbk.txt"), { binary: false, size: 4, text: "中文", encoding: "gb18030", truncated: false });
  assert.deepEqual(await workspace.read("p", "utf8.txt"), { binary: false, size: 6, text: "中文", truncated: false });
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

  const { git, fresh } = setup(t, { list: async () => [{ id: "p", name: "Demo", path: mine.root }] });
  const result = await git.pushPreview("p", "main");
  fresh();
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

test("推送两步落在两个进程里照样推得上；计划在缓存目录，不存推送地址，用过、取消了就没了", async (t) => {
  const remote = fixture(t);
  const mine = fixture(t);
  remote.git("init", "-q", "--bare", "-b", "main");
  mine.init();
  mine.write("initial", "base");
  mine.commit();
  mine.git("remote", "add", "origin", remote.root);
  mine.git("push", "-u", "origin", "main");
  mine.write("mine", "mine");
  mine.commit("mine");
  const { git, fresh, cacheDir } = setup(t, { list: async () => [{ id: "p", name: "Demo", path: mine.root }] });
  const plans = () => readdirSync(path.join(cacheDir, "push-plans"));

  const cancelled = await git.pushPreview("p", "main");
  assert.equal(cancelled.status, "preview");
  if (cancelled.status !== "preview") return;
  assert.equal(plans().length, 1);
  await git.pushCancel(cancelled.preview.requestId);
  assert.deepEqual(plans(), []);
  fresh();
  assert.deepEqual(await git.push("p", { branch: "main", requestId: cancelled.preview.requestId, force: false }), { status: "stale" });

  const result = await git.pushPreview("p", "main");
  assert.equal(result.status, "preview");
  if (result.status !== "preview") return;
  const [file] = plans();
  assert.ok(file);
  const stored = readFileSync(path.join(cacheDir, "push-plans", file), "utf8");
  assert.ok(!stored.includes(remote.root), "推送地址不落盘");
  fresh();
  assert.deepEqual(await git.push("p", { branch: "main", requestId: result.preview.requestId, force: false }), { status: "pushed" });
  assert.equal(remote.git("rev-parse", "main").toString(), mine.git("rev-parse", "main").toString());
  assert.deepEqual(plans(), []);
  assert.deepEqual(await git.push("p", { branch: "main", requestId: result.preview.requestId, force: false }), { status: "stale" });
  assert.deepEqual(await git.push("p", { branch: "main", requestId: "../../etc/passwd", force: false }), { status: "stale" });
});

async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await pause(10);
  assert.ok(check(), "condition did not become true");
}

test("页面看着时定时问 workspace.changes：先补一次 resync，之后只在变了时来，退订就停", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  const { workspace, call } = setup(t, { list: async () => [{ id: "p", name: "Demo", path: f.root }] });
  const notices: WorkspaceInvalidation[] = [];
  let calls = 0;
  const counted = createWorkspace({ call: async <T>(m: string, p?: unknown) => { calls++; return call<T>(m, p); } }).workspace;
  const off = counted.watch("p", (n) => notices.push(n), { intervalMs: 20, interest: () => ({ dirs: [""], files: ["a.txt"] }) });
  t.after(off);
  await until(() => notices.length === 1);
  assert.equal(notices[0]?.resyncRequired, true);
  await pause(80);
  assert.equal(notices.length, 1, "没变就不来");
  f.write("b.txt", "new");
  await until(() => notices.length === 2);
  assert.deepEqual(notices[1]?.invalidatedDirs, [""]);
  assert.equal(notices[1]?.git.worktree, true, "多了一个没跟踪的文件，status 变了");
  off();
  const after = calls;
  await pause(80);
  assert.equal(calls, after, "退订以后不再问");
  assert.ok(workspace);
});

test("同样的查询并成一次：先来的调用方走了，搭车的照样拿到结果；全走了才停，也不往日志里记", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("a.txt", "a");
  f.commit();
  // 故意慢的 git：保证两次调用真的搭在同一趟上
  const tools = fixture(t);
  const slow = path.join(tools.root, "git");
  const ran = path.join(tools.root, "ran.log");
  writeFileSync(ran, "");
  writeFileSync(slow, `#!/bin/sh\nsleep 0.3\necho x >> "${ran}"\nexec git "$@"\n`);
  chmodSync(slow, 0o755);
  const commands = workspaceCommands({ git: new GitReader({ git: slow }) });
  const logs: unknown[] = [];
  const ctx = (signal: AbortSignal): WorkspaceContext => ({
    projects: { list: async () => [{ id: "p", name: "Demo", path: f.root }] }, log: (...args) => logs.push(args), signal, cacheDir: tools.root,
  });
  const status = commands["git.status"];
  assert.ok(status);
  const first = new AbortController();
  const second = new AbortController();
  const a = status({ project: "p" }, ctx(first.signal));
  await pause(50);
  const b = status({ project: "p" }, ctx(second.signal));
  await pause(50);
  first.abort();
  assert.deepEqual(await b, { branch: { oid: f.git("rev-parse", "HEAD").toString().trim(), head: "main" }, files: [] });
  assert.equal((await a as { workspaceError?: { code: number } }).workspaceError?.code, 50000);
  assert.deepEqual(logs, [], "调用方自己走了不算出错");
  // 只有一个人等、他也走了：查询停掉（那个慢 git 在睡醒之前就被杀了，不会再往下跑）
  const before = readFileSync(ran, "utf8").length;
  const only = new AbortController();
  const c = status({ project: "p" }, ctx(only.signal));
  await pause(50);
  only.abort();
  await c;
  await pause(450);
  assert.equal(readFileSync(ran, "utf8").length, before, "没人等了就该停，不该接着跑 git");
});
