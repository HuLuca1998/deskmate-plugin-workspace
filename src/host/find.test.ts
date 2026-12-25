import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";
import { findFiles } from "./find.ts";

test("找文件：仓库里跟踪的、没跟踪的都找得到，被忽略的照 git 的规矩不算（嵌套的 .gitignore 也认）", async (t) => {
  const f = fixture(t);
  f.init();
  for (const dir of ["src/deep/er", "build", "pkg/out", ".config"]) mkdirSync(path.join(f.root, dir), { recursive: true });
  f.write(".gitignore", "build/\n");
  f.write("pkg/.gitignore", "out/\n");
  f.write("src/deep/er/target.ts", "x");
  f.write("build/target.js", "x");
  f.write("pkg/out/target.js", "x");
  f.write(".config/target.json", "x");
  f.commit();
  f.write("src/target-new.ts", "untracked");
  const all = await findFiles(f.root, { query: "target" });
  assert.deepEqual(all.paths, ["src/target-new.ts", ".config/target.json", "src/deep/er/target.ts"]);
  assert.deepEqual([all.total, all.partial], [3, false]);
  // 开了「显示被忽略的文件」才找被忽略的；关了「显示隐藏文件」就不找点开头的
  const withIgnored = await findFiles(f.root, { query: "target", includeIgnored: true });
  assert.ok(withIgnored.paths.includes("build/target.js") && withIgnored.paths.includes("pkg/out/target.js"));
  assert.equal((await findFiles(f.root, { query: "target", includeHidden: false })).paths.includes(".config/target.json"), false);
  assert.deepEqual((await findFiles(f.root, { query: "target", limit: 1 })).paths.length, 1);
  await assert.rejects(findFiles(f.root, { query: "   " }), apiCode(40001, "query"));
});

test("找文件：项目是仓库的子目录时只找这个子目录里的，路径相对项目", async (t) => {
  const f = fixture(t);
  f.init();
  mkdirSync(path.join(f.root, "app/src"), { recursive: true });
  f.write("outside-main.ts", "x");
  f.write("app/src/main.ts", "x");
  f.commit();
  assert.deepEqual((await findFiles(path.join(f.root, "app"), { query: "main" })).paths, ["src/main.ts"]);
});

test("找文件：不是仓库就走目录，不进 .git 和 node_modules", async (t) => {
  const f = fixture(t);
  for (const dir of ["a/b", "node_modules/x", ".git"]) mkdirSync(path.join(f.root, dir), { recursive: true });
  f.write("a/b/readme.txt", "x");
  f.write("node_modules/x/readme.txt", "x");
  f.write(".git/readme.txt", "x");
  f.write("README.md", "x");
  // .git 是个空壳目录：git 认不出仓库，退到走目录
  const got = await findFiles(f.root, { query: "readme" });
  assert.deepEqual(got.paths, ["README.md", "a/b/readme.txt"]);
  assert.equal(got.partial, false);
});
