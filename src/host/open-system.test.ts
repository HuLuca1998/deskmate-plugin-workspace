import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiError, ERRORS } from "./errors.ts";
import { buildOpenCommand, openWithDefault, revealInFinder } from "./open-system.ts";
import { realRoot } from "./paths.ts";

test("buildOpenCommand：macOS 默认打开加 --，访达显示加 -R --", () => {
  assert.deepEqual(buildOpenCommand("open", "/a/-weird.txt", "darwin"), {
    file: "open",
    args: ["--", "/a/-weird.txt"],
  });
  assert.deepEqual(buildOpenCommand("reveal", "/a/-weird.txt", "darwin"), {
    file: "open",
    args: ["-R", "--", "/a/-weird.txt"],
  });
});

test("openWithDefault / revealInFinder：只允许项目内真实路径，拒绝越界与不存在的路径", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dm-ws-open-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "dm-ws-out-"));
  t.after(async () => {
    await rm(tmp, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  await mkdir(path.join(tmp, "sub"));
  await writeFile(path.join(tmp, "sub", "hello.txt"), "hi");
  await writeFile(path.join(outside, "secret.txt"), "no");
  await symlink(path.join(outside, "secret.txt"), path.join(tmp, "escape.txt"));

  const root = await realRoot(tmp);
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const exec = async (file: string, args: readonly string[]) => {
    calls.push({ file, args });
  };

  const r1 = await openWithDefault(root, "sub/hello.txt", { exec, platform: "darwin" });
  const r2 = await revealInFinder(root, "sub", { exec, platform: "darwin" });
  assert.equal(r1.path, path.join(root, "sub", "hello.txt"));
  assert.equal(r2.path, path.join(root, "sub"));
  assert.deepEqual(calls, [
    { file: "open", args: ["--", path.join(root, "sub", "hello.txt")] },
    { file: "open", args: ["-R", "--", path.join(root, "sub")] },
  ]);

  await assert.rejects(
    () => openWithDefault(root, "../outside", { exec, platform: "darwin" }),
    (err: unknown) => err instanceof ApiError && err.code === ERRORS.workspaceBadPath.code,
  );
  await assert.rejects(
    () => revealInFinder(root, "escape.txt", { exec, platform: "darwin" }),
    (err: unknown) => err instanceof ApiError && err.code === ERRORS.workspaceBadPath.code,
  );
  await assert.rejects(
    () => openWithDefault(root, "missing.txt", { exec, platform: "darwin" }),
    (err: unknown) => err instanceof ApiError && err.code === ERRORS.workspaceNotFound.code,
  );
  assert.equal(calls.length, 2, "非法或不存在的路径绝不调用系统命令");
});
