import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TOOL_SPECS, viewKey } from "./core/agent-tools.ts";
import { COMMAND_TIMEOUTS } from "./host/backend.ts";
import * as main from "./main.ts";
import type { CommandContext, OpenTarget } from "./sdk/deskmate.ts";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const manifest = JSON.parse(read("../deskmate-plugin.json")) as Record<string, unknown>;

test("插件接口 3.0：main 只导出 commands，页面调的每条命令、清单里的每个工具都在", () => {
  assert.deepEqual(Object.keys(main).sort(), ["commands"]);
  const called = [...read("./sdk/workspace.ts").matchAll(/call(?:<[^>]*>)?\("([a-zA-Z.]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(called.length >= 20, `页面的方法 ${called.length}`);
  for (const name of [...called, ...TOOL_SPECS.map((t) => t.name)]) assert.equal(typeof main.commands[name], "function", name);
  for (const name of Object.keys(main.commands)) assert.match(name, /^[a-z][a-zA-Z0-9._-]{0,63}$/);
});

test("清单：engines 是 ^3.0，tools 和源码一致（构建生成）、权限对得上，长命令放宽了超时", () => {
  assert.deepEqual(manifest.engines, { deskmate: "^3.0" });
  assert.deepEqual(manifest.tools, JSON.parse(JSON.stringify(TOOL_SPECS)));
  assert.deepEqual(manifest.permissions, { tools: true });
  assert.deepEqual(manifest.commands, Object.fromEntries(Object.entries(COMMAND_TIMEOUTS).map(([k, timeout]) => [k, { timeout }])));
  for (const [name, timeout] of Object.entries(COMMAND_TIMEOUTS)) {
    assert.equal(typeof main.commands[name], "function", name);
    assert.ok(timeout > 30 && timeout <= 600, name);
  }
  assert.equal(JSON.parse(read("../package.json")).version, manifest.version);
});

/** 宿主给工具命令的 ctx：来处、按对话的页面状态、打开 */
function toolCtx(origin: CommandContext["origin"], state: Record<string, Record<string, unknown>>) {
  const opened: { target: OpenTarget; opts: unknown }[] = [];
  const asked: { key: string; session: string | undefined }[] = [];
  const ctx = {
    origin,
    kind: "tool",
    session: {
      async get(key: string, session?: string) {
        asked.push({ key, session });
        return state[session ?? origin?.session ?? ""]?.[key] ?? null;
      },
    },
    async open(target: OpenTarget, opts?: unknown) {
      opened.push({ target, opts });
      return target;
    },
    projects: { list: async () => [] },
  } as unknown as CommandContext;
  return { ctx, opened, asked };
}

test("工具命令：current_view 按调用方的对话读页面报的状态，open_file 开在调用方的对话里", async () => {
  const state = {
    s1: { [viewKey("preview")]: { session: "s1", view: "preview", project: "p", active: true, path: "a.md", lines: [1, 9] } },
    s2: { [viewKey("git")]: { session: "s2", view: "git", project: "p", active: true, commitOid: "abc1234" } },
  };
  const one = toolCtx({ session: "s1", project: "p", agent: "codex" }, state);
  assert.deepEqual(await main.commands.current_view?.({}, one.ctx), { session: "s1", view: "preview", project: "p", path: "a.md", lines: [1, 9] });
  assert.ok(one.asked.every((a) => a.session === "s1"));
  const two = toolCtx({ session: "s2", project: "p" }, state);
  assert.deepEqual(await main.commands.current_view?.({}, two.ctx), { session: "s2", view: "git", project: "p", commitOid: "abc1234" });
  const none = toolCtx({ session: "s3", project: "p" }, state);
  assert.match(String(await main.commands.current_view?.({}, none.ctx)), /no workspace view open/);
  const outside = toolCtx(null, state);
  assert.match(String(await main.commands.current_view?.({}, outside.ctx)), /Not called from a Deskmate conversation/);

  const open = toolCtx({ session: "s1", project: "p" }, state);
  assert.match(String(await main.commands.open_file?.({ path: "docs/a.md", line: 3 }, open.ctx)), /Shown to the owner/);
  assert.deepEqual(open.opened, [{ target: { kind: "file", project: "p", path: "docs/a.md", line: 3 }, opts: { session: "s1" } }]);
});
