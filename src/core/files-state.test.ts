import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampPopoverLeft,
  classifyTreeItemIcon,
  filterSiblingEntries,
  clipCsvCell,
  createLimiter,
  CSV_MAX_CELL_CHARS,
  MAX_PREVIEW_LINES,
  planCsvTable,
  sniffCsvDelimiter,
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

  it("parseCsv：开头的 BOM 不算进第一个表头", () => {
    assert.deepEqual(parseCsv("\uFEFFname,qty\n螺丝,3\n").headers, ["name", "qty"]);
  });

  it("planCsvTable：数据行比表头多出来的列不丢，缺的表头补上；列数有上限", () => {
    const plan = planCsvTable(parseCsv("a,b\n1,2,3,4\n5\n"));
    assert.deepEqual(plan.headers, ["a", "b", "列 3", "列 4"]);
    assert.deepEqual(plan.rows, [["1", "2", "3", "4"], ["5", "", "", ""]]);
    assert.equal(plan.totalCols, 4);
    const wide = planCsvTable({ headers: Array.from({ length: 500 }, (_, i) => `h${i}`), rows: [Array.from({ length: 500 }, (_, i) => String(i))] }, 200);
    assert.deepEqual([wide.headers.length, wide.rows[0]?.length, wide.totalCols], [200, 200, 500]);
  });

  it("clipCsvCell：太长的格子截断显示，悬停提示也有上限", () => {
    assert.deepEqual(clipCsvCell("short"), { shown: "short" });
    const long = clipCsvCell("x".repeat(1000));
    assert.equal(long.shown.length, CSV_MAX_CELL_CHARS + 1);
    assert.equal(long.full?.length, 1000);
    assert.equal(clipCsvCell("x".repeat(1_000_000)).full?.length, CSV_MAX_CELL_CHARS * 10 + 1);
  });

  it("sniffCsvDelimiter：.tsv 用制表符；.csv 第一行没有逗号却有分号的按分号切，引号里的不算", () => {
    assert.equal(sniffCsvDelimiter("a,b\n1,2", ".csv"), ",");
    assert.equal(sniffCsvDelimiter("a;b;c\n1;2;3", ".csv"), ";");
    assert.equal(sniffCsvDelimiter('"x;y",b\n1,2', ".csv"), ",");
    assert.equal(sniffCsvDelimiter('"x,y";b\n1;2', ".csv"), ";");
    assert.equal(sniffCsvDelimiter("a\tb\n1\t2", ".csv"), "\t");
    assert.equal(sniffCsvDelimiter("single\n1,2;3", ".csv"), ",");
    assert.equal(sniffCsvDelimiter("a,b", ".tsv"), "\t");
  });

  it("createLimiter：同时最多跑 N 个，排着的按顺序接上，失败的不卡住后面", async () => {
    const limit = createLimiter(2);
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const job = (id: number, fail = false) => limit(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      order.push(id);
      if (fail) throw new Error(`job ${id}`);
      return id;
    });
    const results = await Promise.allSettled([job(1), job(2, true), job(3), job(4), job(5)]);
    assert.equal(peak, 2);
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
    assert.deepEqual(order.sort(), [1, 2, 3, 4, 5]);
  });
});
