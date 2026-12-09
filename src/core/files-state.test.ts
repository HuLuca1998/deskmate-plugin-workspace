import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildImageContentUrl,
  clampPopoverLeft,
  classifyTreeItemIcon,
  filterSiblingEntries,
  parseCsv,
  prepareTextPreview,
} from "./files-state.ts";

describe("files-state 纯逻辑", () => {
  it("clampPopoverLeft 保证弹层不超出视口左右边界", () => {
    assert.equal(clampPopoverLeft(120, 800, 240, 8), 120);
    assert.equal(clampPopoverLeft(-10, 800, 240, 8), 8);
    assert.equal(clampPopoverLeft(700, 800, 240, 8), 552);
  });

  it("classifyTreeItemIcon 按目录展开态、图片与代码语言分类", () => {
    assert.equal(classifyTreeItemIcon({ kind: "dir", expanded: false, path: "src" }), "folder");
    assert.equal(classifyTreeItemIcon({ kind: "dir", expanded: true, path: "src" }), "folder-open");
    assert.equal(classifyTreeItemIcon({ kind: "file", expanded: false, path: "logo.png" }), "file-image");
    assert.equal(classifyTreeItemIcon({ kind: "file", expanded: false, path: "app.ts" }), "file-code");
    assert.equal(classifyTreeItemIcon({ kind: "file", expanded: false, path: "notes.unknown" }), "file");
  });

  it("filterSiblingEntries 隐藏 .git 目录并按 limit 截断", () => {
    const entries = [
      { name: ".git", kind: "dir" as const },
      { name: ".git", kind: "file" as const },
      { name: "a.ts", kind: "file" as const },
      { name: "b.ts", kind: "file" as const },
      { name: "c.ts", kind: "file" as const },
    ];
    const res = filterSiblingEntries(entries, 2);
    assert.equal(res.total, 4);
    assert.equal(res.truncated, true);
    assert.deepEqual(
      res.items.map((e) => `${e.kind}:${e.name}`),
      ["file:.git", "file:a.ts"],
    );
  });

  it("buildImageContentUrl 正确区分无参和已有查询参数", () => {
    assert.equal(buildImageContentUrl("https://host/img.png"), "https://host/img.png");
    assert.equal(buildImageContentUrl("https://host/img.png", 123), "https://host/img.png?t=123");
    assert.equal(buildImageContentUrl("https://host/img.png?tok=a", 456), "https://host/img.png?tok=a&t=456");
    assert.equal(buildImageContentUrl("", 789), "");
  });

  it("prepareTextPreview 统一 CRLF、计算跨行注释状态与行号位数", () => {
    const prep = prepareTextPreview("src/a.ts", "/* head\r\nmid\r\n*/\r\nconst x = 1;");
    assert.equal(prep.lang, "ts");
    assert.equal(prep.lines.length, 4);
    assert.deepEqual(Array.from(prep.lineStates), [0, 1, 1, 0]);
    assert.equal(prep.gutterDigits, 1);

    const many = prepareTextPreview("plain.txt", new Array(100).fill("x").join("\n"));
    assert.equal(many.gutterDigits, 3);
  });

  it("parseCsv 支持引号转义、CRLF 与按上限截断行数", () => {
    const csv = 'name,note\r\n"a,b","say ""hi"""\r\nc,d\r\ne,f\r\n';
    const parsed = parseCsv(csv, ",", 2);
    assert.deepEqual(parsed.headers, ["name", "note"]);
    assert.deepEqual(parsed.rows, [["a,b", 'say "hi"'], ["c", "d"]]);
    assert.equal(parsed.totalRows, 3);
    assert.equal(parsed.truncated, true);
  });
});
