import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildConflictDiff, buildUntrackedDiff, computeInlineSpans, parseUnifiedDiff } from "./diff.ts";

const SAMPLE_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -10,5 +10,6 @@ function start() {",
  " const port = 3000;",
  "-const host = '127.0.0.1';",
  "+const host = 'localhost';",
  " console.log(host, port);",
  "+console.log('ready');",
  " return true;",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("parseUnifiedDiff 解析与行内高亮", () => {
  it("准确解析 hunk、行号、增删行数和无尾换行元信息", () => {
    const parsed = parseUnifiedDiff(SAMPLE_PATCH);
    assert.equal(parsed.binary, false);
    assert.equal(parsed.empty, false);
    assert.equal(parsed.hunks, 1);
    assert.equal(parsed.additions, 2);
    assert.equal(parsed.deletions, 1);

    assert.equal(parsed.rows[0]?.kind, "hunk");
    assert.deepEqual(
      parsed.rows.slice(1, 6).map((r) => [r.kind, r.oldLine, r.newLine, r.text]),
      [
        ["ctx", 10, 10, "const port = 3000;"],
        ["del", 11, null, "const host = '127.0.0.1';"],
        ["add", null, 11, "const host = 'localhost';"],
        ["ctx", 12, 12, "console.log(host, port);"],
        ["add", null, 13, "console.log('ready');"],
      ],
    );
    assert.equal(parsed.rows[parsed.rows.length - 1]?.kind, "meta");

    // 第 11 行被修改，应自动生成行内差异片段，只高亮 '127.0.0.1' -> 'localhost'
    const delRow = parsed.rows[2];
    const addRow = parsed.rows[3];
    assert.ok(delRow !== undefined && delRow.spans !== undefined);
    assert.ok(addRow !== undefined && addRow.spans !== undefined);
    assert.deepEqual(
      delRow.spans.filter((s) => s.changed).map((s) => s.text),
      ["127.0.0.1"],
    );
    assert.deepEqual(
      addRow.spans.filter((s) => s.changed).map((s) => s.text),
      ["localhost"],
    );
  });

  it("识别二进制补丁与空补丁", () => {
    const bin = parseUnifiedDiff(
      "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
    );
    assert.equal(bin.binary, true);
    assert.equal(bin.empty, false);

    const empty = parseUnifiedDiff("");
    assert.equal(empty.empty, true);
    assert.equal(empty.binary, false);
  });

  it("整行重写共同度低于阈值时不产生零碎行内片段", () => {
    assert.equal(computeInlineSpans("abcdef", "uvwxyz"), null);
    assert.equal(computeInlineSpans("same", "same"), null);
  });

  it("buildUntrackedDiff 把未跟踪文件构造成全新增行列表", () => {
    const res = buildUntrackedDiff("line1\nline2\n");
    assert.equal(res.additions, 2);
    assert.equal(res.deletions, 0);
    assert.equal(res.rows[1]?.newLine, 1);
    assert.equal(res.rows[2]?.text, "line2");
  });

  it("识别合并冲突的 @@@ 组合 diff，并用 buildConflictDiff 标出冲突块", () => {
    const combined = [
      "diff --cc src/conflict.ts",
      "index 111,222..000",
      "@@@ -1,3 -1,3 +1,7 @@@",
      "  const a = 1;",
      "++<<<<<<< HEAD",
      " +const b = 'ours';",
      "++=======",
      "+ const b = 'theirs';",
      "++>>>>>>> origin/main",
      "--const old = 0;",
    ].join("\n");
    const parsed = parseUnifiedDiff(combined);
    assert.equal(parsed.empty, false);
    assert.equal(parsed.hunks, 1);
    assert.equal(parsed.additions, 5);
    assert.equal(parsed.deletions, 1);
    assert.equal(parsed.rows[1]?.text, "const a = 1;");

    const fallback = buildConflictDiff("keep\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n");
    assert.equal(fallback.empty, false);
    assert.equal(fallback.hunks, 1);
    assert.equal(fallback.deletions, 1);
    assert.equal(fallback.additions, 1);
    assert.deepEqual(fallback.rows.map((r) => r.kind), ["ctx", "hunk", "del", "meta", "add", "hunk"]);
  });
});
