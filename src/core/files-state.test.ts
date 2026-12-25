import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampPopoverLeft,
  classifyTreeItemIcon,
  filterSiblingEntries,
  MAX_PREVIEW_LINES,
  parseCsv,
  prepareTextPreview,
  textPreviewBanner,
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

  it("textPreviewBanner：编码、没读全、关了高亮几条都成立就都说，都没有回 null", () => {
    assert.equal(textPreviewBanner({ truncated: false, size: 10 }), null);
    assert.match(textPreviewBanner({ truncated: false, size: 10, encoding: "gb18030" }) ?? "", /GB18030/);
    assert.match(textPreviewBanner({ truncated: false, size: 10, encoding: "unknown" }) ?? "", /乱码/);
    const both = textPreviewBanner({ truncated: true, size: 3 * 1024 * 1024, plainFallback: true }) ?? "";
    // 以前两条同时成立只说「已退回纯文本」，主人不知道文件没读全
    assert.match(both, /共 3\.00 MB.*只显示了开头一段/);
    assert.match(both, /已关闭语法高亮/);
  });

  it("prepareTextPreview：行数超过虚拟列表画得出的上限时截掉并记下原本多少行", () => {
    const small = prepareTextPreview("a.txt", "x\ny");
    assert.equal(small.totalLines, undefined);
    const huge = prepareTextPreview("a.log", "\n".repeat(MAX_PREVIEW_LINES + 10));
    assert.equal(huge.lines.length, MAX_PREVIEW_LINES);
    assert.equal(huge.totalLines, MAX_PREVIEW_LINES + 11);
    assert.equal(huge.lineStates.length, MAX_PREVIEW_LINES);
    assert.match(textPreviewBanner({ truncated: false, size: 1, ...huge }) ?? "", /只显示前 1,500,000 行/);
  });
});
