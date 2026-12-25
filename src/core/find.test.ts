import assert from "node:assert/strict";
import test from "node:test";
import { foundRows, rankFiles } from "./find.ts";

const FILES = [
  "README.md", "src/core/tree.ts", "src/core/tree.test.ts", "src/ui/tree-view.ts", "src/ui/tree-page.ts",
  "docs/tree/notes.md", ".github/workflows/tree.yml", "src/host/git.ts", "TREE", "dist/ui/tree.css",
];

test("rankFiles：不分大小写按名字找，文件名越像排得越前；只在目录名里的排最后", () => {
  const got = rankFiles(FILES, "tree", { limit: 50, includeHidden: true });
  assert.equal(got.total, 8);
  assert.deepEqual(got.paths, [
    "TREE",
    "dist/ui/tree.css", "src/core/tree.ts", "src/ui/tree-page.ts", "src/ui/tree-view.ts", "src/core/tree.test.ts", ".github/workflows/tree.yml",
    "docs/tree/notes.md",
  ]);
});

test("rankFiles：几个词都要出现；带斜杠的词按路径找；没有词就没有结果", () => {
  assert.deepEqual(rankFiles(FILES, "tree test", { limit: 50, includeHidden: true }).paths, ["src/core/tree.test.ts"]);
  assert.deepEqual(rankFiles(FILES, "UI/TREE", { limit: 50, includeHidden: true }).paths, ["dist/ui/tree.css", "src/ui/tree-page.ts", "src/ui/tree-view.ts"]);
  assert.deepEqual(rankFiles(FILES, "   ", { limit: 50, includeHidden: true }), { paths: [], total: 0 });
  assert.deepEqual(rankFiles(FILES, "nope", { limit: 50, includeHidden: true }), { paths: [], total: 0 });
});

test("rankFiles：超过上限只给前几个但数得出总数；隐藏文件按开关算；重复的路径只算一次", () => {
  const cut = rankFiles(FILES, "tree", { limit: 3, includeHidden: true });
  assert.deepEqual([cut.paths.length, cut.total], [3, 8]);
  const visible = rankFiles([...FILES, "src/core/tree.ts"], "tree", { limit: 50, includeHidden: false });
  assert.equal(visible.total, 7);
  assert.equal(visible.paths.includes(".github/workflows/tree.yml"), false);
});

test("foundRows：一行一个文件、带上所在目录和 Git 状态；没找到、没显示全、没找全各有一行说明", () => {
  const deco = new Map([["src/core/tree.ts", { badge: "M", tone: "warn" as const, ignored: false }]]);
  const rows = foundRows({ paths: ["TREE", "src/core/tree.ts"], total: 9, partial: true }, " tree ", deco);
  assert.deepEqual(rows.map((r) => [r.kind, r.name, r.detail, r.gitBadge]), [
    ["file", "TREE", undefined, undefined],
    ["file", "tree.ts", "src/core", "M"],
    ["notice", "还有 7 个匹配，接着输入可以缩小范围", undefined, undefined],
    ["notice", "项目里的文件太多，没有全部找一遍", undefined, undefined],
  ]);
  assert.deepEqual(rows.map((r) => r.path).slice(0, 2), ["TREE", "src/core/tree.ts"]);
  const none = foundRows({ paths: [], total: 0, partial: false }, "ghost");
  assert.deepEqual(none.map((r) => [r.kind, r.name]), [["notice", "整个项目里没有名字带「ghost」的文件"]]);
});
