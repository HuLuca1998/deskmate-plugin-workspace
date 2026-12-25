import assert from "node:assert/strict";
import test from "node:test";
import { completeUtf8Length, decodeText } from "./decode.ts";

test("解码：UTF-8 原样（不带 encoding），开头的 BOM 去掉", () => {
  assert.deepEqual(decodeText(Buffer.from("中文 abc 😀"), false), { text: "中文 abc 😀" });
  assert.deepEqual(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61]), false), { text: "a" });
  assert.deepEqual(decodeText(Buffer.alloc(0), false), { text: "" });
});

test("解码：只读了前一段、截在多字节字符中间，不当成「不是 UTF-8」", () => {
  const whole = Buffer.from("ab中文😀");
  for (let cut = 1; cut < whole.length; cut++) {
    const got = decodeText(whole.subarray(0, cut), true);
    assert.equal(got.encoding, undefined, `cut=${cut}`);
    assert.ok("ab中文😀".startsWith(got.text), `cut=${cut} → ${JSON.stringify(got.text)}`);
  }
  assert.equal(completeUtf8Length(Buffer.from("中")), 3);
  assert.equal(completeUtf8Length(Buffer.from("中").subarray(0, 2)), 0);
  assert.equal(completeUtf8Length(Buffer.from("a😀").subarray(0, 4)), 1);
  // 没截断的文件末尾是半个字符：那就真的不是合法 UTF-8
  assert.notEqual(decodeText(Buffer.from("中").subarray(0, 2), false).encoding, undefined);
});

test("解码：GBK / GB18030 的老文件按它解出来并说明；认不出的硬解并标 unknown", () => {
  // 「中文」的 GBK 字节
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0x61]);
  assert.deepEqual(decodeText(gbk, false), { text: "中文\na", encoding: "gb18030" });
  // 截在一个汉字中间
  assert.deepEqual(decodeText(gbk.subarray(0, 3), true), { text: "中", encoding: "gb18030" });
  // 0xff 在 UTF-8 和 GB18030 里都不合法
  const junk = decodeText(Buffer.from([0x61, 0xff, 0xff, 0x62]), false);
  assert.equal(junk.encoding, "unknown");
  assert.match(junk.text, /^a.*b$/);
});
