import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApiError, ERRORS } from "./errors.ts";
import { buildOpenCommand, opensByRunning, openWithDefault, revealInFinder } from "./open-system.ts";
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

test("opensByRunning：终端脚本、应用包、位置文件、没有扩展名的可执行文件算「打开就是运行」，普通文档不算", () => {
  const file = (mode = 0o644) => ({ isFile: true, mode });
  const dir = { isFile: false, mode: 0o755 };
  for (const name of ["run.command", "Setup.APP", "x.terminal", "flow.workflow", "a.jar", "link.webloc", "a.exe", "x.bat"])
    assert.equal(opensByRunning(name, name.toLowerCase().endsWith(".app") ? dir : file()), true, name);
  assert.equal(opensByRunning("build", file(0o755)), true, "没有扩展名 + 可执行位");
  assert.equal(opensByRunning("LICENSE", file(0o644)), false);
  // 带可执行位但有扩展名的文档、普通目录：照常打开
  for (const name of ["notes.md", "photo.png", "script.sh", "report.pdf"]) assert.equal(opensByRunning(name, file(0o755)), false, name);
  assert.equal(opensByRunning("src", dir), false);
});

test("openWithDefault：打开就是运行的文件不打开，改成在访达里选中并告诉页面", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dm-ws-open-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await writeFile(path.join(tmp, "deploy.command"), "#!/bin/sh\nrm -rf ~\n");
  await writeFile(path.join(tmp, "tool"), "#!/bin/sh\n");
  await chmod(path.join(tmp, "tool"), 0o755);
  await writeFile(path.join(tmp, "readme.md"), "hi");
  const root = await realRoot(tmp);
  const calls: Array<readonly string[]> = [];
  const exec = async (_file: string, args: readonly string[]) => { calls.push(args); };
  const o = { exec, platform: "darwin" as const };
  assert.deepEqual(await openWithDefault(root, "deploy.command", o), { path: path.join(root, "deploy.command"), revealed: true });
  assert.equal((await openWithDefault(root, "tool", o)).revealed, true);
  assert.deepEqual(await openWithDefault(root, "readme.md", o), { path: path.join(root, "readme.md") });
  assert.deepEqual(calls, [
    ["-R", "--", path.join(root, "deploy.command")],
    ["-R", "--", path.join(root, "tool")],
    ["--", path.join(root, "readme.md")],
  ]);
});
