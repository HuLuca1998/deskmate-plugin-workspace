import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const uiDir = fileURLToPath(new URL("../../ui", import.meta.url));
const sheets = readdirSync(uiDir).filter((name) => name.endsWith(".css")).map((name) => ({ name, css: readFileSync(path.join(uiDir, name), "utf8") }));

/** 去掉注释再查，注释里可以提到色值和变量名 */
const code = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

test("样式里不写死色值：只用主题变量", () => {
  assert.ok(sheets.length >= 4);
  for (const { name, css } of sheets) {
    assert.deepEqual(code(css).match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g) ?? [], [], name);
  }
});

test("强调色当文字用时走 --primary-ink（--primary-text），不直接用只保证 3:1 的 --primary", () => {
  for (const { name, css } of sheets) {
    // border-color、text-decoration-color 这些不算文字
    assert.deepEqual(code(css).match(/(?<![-\w])color:\s*var\(--primary\)/g) ?? [], [], name);
  }
  const common = sheets.find((s) => s.name === "common.css")?.css ?? "";
  assert.match(common, /--primary-ink:\s*var\(--primary-text,\s*var\(--primary\)\)/);
});

test("不在文字上再乘透明度把对比度压下去（被忽略的文件、分支牌前缀）", () => {
  const rule = (css: string, selector: string) => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(code(css))?.[1] ?? "";
  const tree = sheets.find((s) => s.name === "tree.css")?.css ?? "";
  const git = sheets.find((s) => s.name === "git.css")?.css ?? "";
  assert.ok(rule(tree, ".tree-row.is-ignored").includes("--muted-foreground"));
  assert.doesNotMatch(rule(tree, ".tree-row.is-ignored"), /opacity/);
  assert.doesNotMatch(rule(git, ".branch-filter-pill.is-foreign .bfp-prefix"), /opacity/);
});
