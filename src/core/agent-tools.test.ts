import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenTarget } from "../sdk/deskmate.ts";
import { agentTools, pickView, readViewReport, readViewState, VIEW_IDS, type ViewState } from "./agent-tools.ts";
import type { SessionViewId } from "./session-state.ts";

/** 宿主按对话存的页面状态（ctx.session）：对话 → 视图 → 页面报的原样 */
class Sessions {
  private readonly bySession = new Map<string, Map<SessionViewId, unknown>>();
  set(raw: Record<string, unknown>): void {
    const session = String(raw.session);
    const views = this.bySession.get(session) ?? new Map<SessionViewId, unknown>();
    this.bySession.set(session, views);
    views.set(raw.view as SessionViewId, raw.active === false ? null : raw);
  }
  async view(session: string): Promise<ViewState | undefined> {
    const views: Partial<Record<SessionViewId, ViewState>> = {};
    for (const id of VIEW_IDS) {
      const v = readViewState(this.bySession.get(session)?.get(id) ?? null, session, id);
      if (v) views[id] = v;
    }
    return pickView(views);
  }
}

function setup(registry = new Sessions(), fail?: unknown) {
  const opened: { target: OpenTarget; session: string | undefined }[] = [];
  const tools = agentTools({
    open: async (target, session) => {
      if (fail) throw fail;
      opened.push({ target, session });
      return "path" in target ? { ...target, path: target.path.replace("/root/", "") } : target;
    },
    exists: async (_project, path) => (path.includes("gone") ? false : path.includes("unknown") ? undefined : true),
    view: (session) => registry.view(session),
  });
  const run = (name: string, args: Record<string, unknown>, origin: { session: string; project: string } | null = { session: "s1", project: "p" }) =>
    tools.find((t) => t.name === name)?.run(args, origin ? { origin } : {});
  return { tools, opened, run, registry };
}

test("工具名合法、都写了说明，只有 current_view 是只读", () => {
  const { tools } = setup();
  assert.deepEqual(tools.map((t) => t.name), ["open_file", "show_changes", "show_commit", "current_view"]);
  for (const t of tools) {
    assert.match(t.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(t.description.length > 40);
  }
  assert.deepEqual(tools.map((t) => t.effect), ["local", "local", "local", "read"]);
});

test("open_file：用调用来处的项目和对话，行号只收正整数，回话里是宿主转好的路径", async () => {
  const s = setup();
  assert.match(String(await s.run("open_file", { path: " /root/docs/a.md ", line: 12 })), /docs\/a\.md at line 12/);
  await s.run("open_file", { path: "b.ts", line: 0 });
  await s.run("open_file", { path: "c.ts", line: "3" });
  await s.run("open_file", { path: "d.ts", line: "x" });
  assert.deepEqual(s.opened, [
    { target: { kind: "file", project: "p", path: "/root/docs/a.md", line: 12 }, session: "s1" },
    { target: { kind: "file", project: "p", path: "b.ts" }, session: "s1" },
    { target: { kind: "file", project: "p", path: "c.ts", line: 3 }, session: "s1" },
    { target: { kind: "file", project: "p", path: "d.ts" }, session: "s1" },
  ]);
  assert.match(String(await s.run("open_file", { path: "gone.md" })), /There is no file at gone\.md/);
  assert.match(String(await s.run("open_file", { path: "unknown.md" })), /Shown to the owner/);
  assert.match(String(await s.run("open_file", {})), /Give the file's path/);
  assert.equal(s.opened.length, 6);
});

test("不是从对话调的不开；路径在项目外回的话告诉模型该怎么办", async () => {
  const s = setup();
  assert.match(String(await s.run("open_file", { path: "a.md" }, null)), /Not called from a Deskmate conversation/);
  assert.equal(s.opened.length, 0);
  assert.match(String(await setup(undefined, { code: 40001 }).run("show_changes", { path: "/x" })), /outside the project root/);
  assert.match(String(await setup(undefined, new Error("boom")).run("open_file", { path: "a" })), /boom/);
});

test("show_changes、show_commit：变成 gitDiff、commit 目标；提交号不像样的不发", async () => {
  const s = setup();
  await s.run("show_changes", { path: "src/a.ts" });
  await s.run("show_commit", { oid: "A8F2C1D" });
  assert.match(String(await s.run("show_commit", { oid: "--help" })), /commit hash/);
  assert.deepEqual(s.opened.map((o) => o.target), [
    { kind: "gitDiff", project: "p", path: "src/a.ts" },
    { kind: "commit", project: "p", oid: "a8f2c1d" },
  ]);
});

test("current_view 按对话 session 隔离，绝不串对话，并按选区与视图优先级返回", async () => {
  const reg = new Sessions();
  const s = setup(reg);
  assert.match(String(await s.run("current_view", {}, { session: "s1", project: "p" })), /no workspace view open/);

  // 对话 s1 打开了预览，对话 s2 打开了 Git
  reg.set({ session: "s1", view: "tree", project: "p", active: true, path: "src" });
  reg.set({ session: "s1", view: "preview", project: "p", active: true, path: "a.md", lines: [3, 40], selection: "x".repeat(5000) });
  reg.set({ session: "s2", view: "git", project: "p2", active: true, commitOid: "abc1234" });

  const v1 = await s.run("current_view", {}, { session: "s1", project: "p" });
  assert.deepEqual(v1, {
    session: "s1", view: "preview", project: "p", path: "a.md", lines: [3, 40], selection: "x".repeat(4000),
  });
  const v2 = await s.run("current_view", {}, { session: "s2", project: "p" });
  assert.deepEqual(v2, { session: "s2", view: "git", project: "p2", commitOid: "abc1234", note: "This is a different project from this conversation's." });

  // 关闭 s1 的预览视图后自动回落到 tree，再关闭 tree 后恢复为空
  reg.set({ session: "s1", view: "preview", active: false });
  assert.deepEqual(await s.run("current_view", {}, { session: "s1", project: "p" }), {
    session: "s1", view: "tree", project: "p", path: "src",
  });
  reg.set({ session: "s1", view: "tree", active: false });
  assert.match(String(await s.run("current_view", {}, { session: "s1", project: "p" })), /no workspace view open/);
  assert.match(String(await s.run("current_view", {}, null)), /Not called from a Deskmate conversation/);

  // 非法上报一律丢弃
  for (const bad of [null, {}, { session: "s1", view: "unknown", project: "p" }, { session: "s1", view: "preview" }]) {
    assert.equal(readViewReport(bad), undefined);
  }
  assert.equal(readViewReport({ session: "s1", view: "preview", project: "p", lines: [0, 2] })?.lines, undefined);
  // 倒着的行号、太长的路径、不像提交号的提交号：不收
  const base = { session: "s1", view: "preview", project: "p" };
  assert.equal(readViewReport({ ...base, lines: [9, 3] })?.lines, undefined);
  assert.deepEqual(readViewReport({ ...base, lines: [3, 9] })?.lines, [3, 9]);
  assert.equal(readViewReport({ ...base, path: "x".repeat(5000) })?.path, undefined);
  assert.equal(readViewReport({ ...base, commitOid: "not-an-oid; rm -rf" })?.commitOid, undefined);
  assert.equal(readViewReport({ ...base, commitOid: "A1B2C3D4" })?.commitOid, "A1B2C3D4");
});

test("宿主存着的视图状态：只认对得上视图、还在看的；对话按读的那个算", () => {
  const raw = { session: "other", view: "preview", project: "p", active: true, path: "a.md" };
  assert.deepEqual(readViewState(raw, "s1", "preview"), { session: "s1", view: "preview", project: "p", path: "a.md" });
  assert.equal(readViewState(raw, "s1", "git"), undefined);
  assert.equal(readViewState({ ...raw, active: false }, "s1", "preview"), undefined);
  assert.equal(readViewState("junk", "s1", "preview"), undefined);
});
