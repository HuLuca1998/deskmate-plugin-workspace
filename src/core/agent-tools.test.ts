import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenTarget } from "../sdk/deskmate.ts";
import { agentTools, readView, type ViewState } from "./agent-tools.ts";

function setup(view?: ViewState, fail?: unknown) {
  const opened: { target: OpenTarget; session: string | undefined }[] = [];
  const tools = agentTools({
    open: async (target, session) => {
      if (fail) throw fail;
      opened.push({ target, session });
      return "path" in target ? { ...target, path: target.path.replace("/root/", "") } : target;
    },
    exists: async (_project, path) => (path.includes("gone") ? false : path.includes("unknown") ? undefined : true),
    view: () => view,
  });
  const run = (name: string, args: Record<string, unknown>, origin: { session: string; project: string } | null = { session: "s1", project: "p" }) =>
    tools.find((t) => t.name === name)?.run(args, origin ? { origin } : {});
  return { tools, opened, run };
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
  // 文件不在：照实说，不说「已经给主人看了」；查不了的照常算开了
  assert.match(String(await s.run("open_file", { path: "gone.md" })), /There is no file at gone\.md/);
  assert.match(String(await s.run("open_file", { path: "unknown.md" })), /Shown to the owner/);
  assert.match(String(await s.run("open_file", {})), /Give the file's path/);
  assert.equal(s.opened.length, 6);
});

test("不是从对话调的不开；没授权、路径在项目外回的话告诉模型该怎么办", async () => {
  const s = setup();
  assert.match(String(await s.run("open_file", { path: "a.md" }, null)), /Not called from a Deskmate conversation/);
  assert.equal(s.opened.length, 0);
  assert.match(String(await setup(undefined, { code: 40303 }).run("open_file", { path: "a.md" })), /has not allowed/);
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

test("current_view：没开着说没有；别的项目的带一句提醒；页面报来的状态逐项检查", () => {
  assert.match(String(setup().run("current_view", {})), /no file open/);
  const view = readView({ page: "files", project: "p", path: "a.md", lines: [3, 40], selection: "x".repeat(5000), junk: 1 });
  assert.deepEqual(view, { page: "files", project: "p", path: "a.md", lines: [3, 40], selection: "x".repeat(4000) });
  assert.deepEqual(setup(view).run("current_view", {}), view);
  assert.ok((setup(view).run("current_view", {}, { session: "s", project: "other" }) as { note?: string }).note);
  for (const bad of [null, {}, { page: "x", project: "p" }, { page: "files" }]) assert.equal(readView(bad), undefined);
  assert.equal(readView({ page: "git", project: "p", lines: [0, 2] })?.lines, undefined);
});
