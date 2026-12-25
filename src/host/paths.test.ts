import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ERRORS } from "./errors.ts";
import { fileError, realRoot, relativePath, resolveInside } from "./paths.ts";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";

test("路径：拒绝越界、绝对路径、空字节、超长和非字符串", async (t) => {
  const { root } = fixture(t);
  for (const rel of [
    "..",
    "../x",
    "a/../../x",
    root,
    "a\0b",
    "x".repeat(4097),
    42 as unknown as string,
  ]) {
    await assert.rejects(resolveInside(root, rel), apiCode(40005));
  }
  assert.equal(await realRoot(root), root);
  assert.equal(await resolveInside(root, ""), root);
  assert.equal(await resolveInside(root, "."), root);
  await assert.rejects(resolveInside(root, "missing"), apiCode(40408));
});
test("路径：内部链接允许，外部链接和同前缀兄弟目录拒绝", async (t) => {
  const { root } = fixture(t);
  const outside = fixture(t).root;
  mkdirSync(path.join(root, "inside"));
  symlinkSync(path.join(root, "inside"), path.join(root, "ok"));
  symlinkSync(outside, path.join(root, "bad"));
  // root 的字符串前缀相同，不代表仍在目录边界以内。
  const parent = fixture(t).root;
  mkdirSync(path.join(parent, "project"));
  mkdirSync(path.join(parent, "project-outside"));
  symlinkSync(
    path.join(parent, "project-outside"),
    path.join(parent, "project", "escape"),
  );
  assert.equal(await resolveInside(root, "ok"), path.join(root, "inside"));
  await assert.rejects(resolveInside(root, "bad"), apiCode(40005));
  await assert.rejects(
    resolveInside(path.join(parent, "project"), "escape"),
    apiCode(40005),
  );
});

test("路径：双点开头的名字允许，只有完整父目录段拒绝", () => {
  for (const rel of ["..foo", "a/..b", "...", "..hidden"]) {
    assert.equal(relativePath(rel), rel);
  }
  for (const rel of ["..", "a/../..", "../x"]) {
    assert.throws(() => relativePath(rel), apiCode(40005));
  }
});

test("文件系统错误各有各的说法：不在、没权限、路径不成立，别的才算出错", () => {
  const def = (code: string) => fileError(Object.assign(new Error(code), { code }), "x").def;
  assert.equal(def("ENOENT"), ERRORS.workspaceNotFound);
  assert.equal(def("ENOTDIR"), ERRORS.workspaceNotFound);
  assert.equal(def("EACCES"), ERRORS.workspaceDenied);
  assert.equal(def("EPERM"), ERRORS.workspaceDenied);
  assert.equal(def("ELOOP"), ERRORS.workspaceBadPath);
  assert.equal(def("ENAMETOOLONG"), ERRORS.workspaceBadPath);
  assert.equal(def("EIO"), ERRORS.internal);
});
