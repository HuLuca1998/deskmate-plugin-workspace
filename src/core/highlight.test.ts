import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeLineStates, detectLanguage, languageDisplayName, resolveFenceLanguage, tokenizeLine } from "./highlight.ts";

describe("代码高亮器（零依赖主题词法切分）", () => {
  it("按扩展名和特殊文件名识别语言", () => {
    assert.equal(detectLanguage("src/ui/app.tsx"), "ts");
    assert.equal(detectLanguage("package.json"), "json");
    assert.equal(detectLanguage("styles/common.css"), "css");
    assert.equal(detectLanguage("docs/guide.md"), "md");
    assert.equal(detectLanguage("Makefile"), "sh");
    assert.equal(detectLanguage("README.unknown"), "plain");
  });

  it("正确识别 TypeScript 关键字、类型、函数、字符串、数字与注释", () => {
    const tokens = tokenizeLine("export const count: MyType = calc(42, 'ok'); // note", "ts", 0);
    const byType = (t: string) => tokens.filter((x) => x.type === t).map((x) => x.text);
    assert.deepEqual(byType("kw"), ["export", "const"]);
    assert.deepEqual(byType("type"), ["MyType"]);
    assert.deepEqual(byType("fn"), ["calc"]);
    assert.deepEqual(byType("num"), ["42"]);
    assert.deepEqual(byType("str"), ["'ok'"]);
    assert.deepEqual(byType("com"), ["// note"]);
    // 拼接回原串不得丢字符
    assert.equal(tokens.map((t) => t.text).join(""), "export const count: MyType = calc(42, 'ok'); // note");
  });

  it("跨行块注释状态预扫描正确传递且 /*/ 不提前结束", () => {
    const lines = [
      "const a = 1; /* start",
      "still comment",
      "end */ const b = 2;",
      "/*/",
      "still in comment",
      "*/",
    ];
    const states = computeLineStates(lines, "ts");
    assert.deepEqual(Array.from(states), [0, 1, 1, 0, 1, 1]);

    const midTokens = tokenizeLine(lines[1] ?? "", "ts", states[1] as 0 | 1);
    assert.deepEqual(midTokens, [{ type: "com", text: "still comment" }]);

    const slashTokens = tokenizeLine("/*/ const x = 1;", "ts", 0);
    assert.deepEqual(slashTokens, [{ type: "com", text: "/*/ const x = 1;" }]);
  });

  it("JSON 区分属性键与字符串值", () => {
    const tokens = tokenizeLine('  "name": "workspace",', "json", 0);
    assert.equal(tokens.find((t) => t.text === '"name"')?.type, "prop");
    assert.equal(tokens.find((t) => t.text === '"workspace"')?.type, "str");
  });

  it("超过 2000 字符的超长行退回纯文本不切词", () => {
    const longLine = `const x = ${"1 + ".repeat(600)}0;`;
    assert.ok(longLine.length > 2000);
    const tokens = tokenizeLine(longLine, "ts", 0);
    assert.deepEqual(tokens, [{ type: "plain", text: longLine }]);
  });

  it("底栏语言显示名区分 .js/.ts、.svg/.html", () => {
    assert.equal(languageDisplayName("app.js"), "JavaScript");
    assert.equal(languageDisplayName("app.ts"), "TypeScript");
    assert.equal(languageDisplayName("icon.svg"), "SVG");
    assert.equal(languageDisplayName("index.html"), "HTML");
    assert.equal(languageDisplayName("unknown.xyz"), "纯文本");
  });

  it("正则字面量 /\\/\\*/ 不误触发块注释，跨行模板字符串保持字符串态", () => {
    const lines = [
      "const re = /\\/\\*/g;",
      "const ok = 1;",
      "const tpl = `first line",
      "const stillString = 2;",
      "end`; const after = 3;",
    ];
    const states = computeLineStates(lines, "ts");
    assert.deepEqual(Array.from(states), [0, 0, 0, 2, 2]);

    const t1 = tokenizeLine(lines[0]!, "ts", 0);
    assert.equal(t1.some((t) => t.type === "com"), false);
    assert.equal(t1.find((t) => t.text === "/\\/\\*/g")?.type, "str");

    const t3 = tokenizeLine(lines[3]!, "ts", states[3] as 0 | 1 | 2);
    assert.deepEqual(t3, [{ type: "str", text: "const stillString = 2;" }]);

    const t4 = tokenizeLine(lines[4]!, "ts", states[4] as 0 | 1 | 2);
    assert.equal(t4[0]?.type, "str");
    assert.equal(t4.find((t) => t.text === "const")?.type, "kw");
  });

  it("TSX / JSX 里连着的结束标签不被当成正则；箭头函数、赋值后面的正则照旧认", () => {
    const jsx = tokenizeLine("<li><a>x</a></li>", "ts", 0);
    assert.equal(jsx.some((t) => t.type === "str"), false, JSON.stringify(jsx));
    assert.equal(tokenizeLine("<a href={u}>/docs</a>", "ts", 0).some((t) => t.type === "str"), false);
    assert.equal(tokenizeLine("list.filter((s) => /re/.test(s))", "ts", 0).find((t) => t.type === "str")?.text, "/re/");
    assert.equal(tokenizeLine("const re = /a+b/gi;", "ts", 0).find((t) => t.type === "str")?.text, "/a+b/gi");
    // 预扫描用的是同一个判断：结束标签后面的反引号不被吞进「正则」
    assert.deepEqual(Array.from(computeLineStates(["<li><a>x</a></li>; const t = `open", "still"], "ts")), [0, 2]);
  });

  it("预扫描跳过超长的行：一行里几万个像正则开头的 / 不再每个都扫到行尾", () => {
    const evil = "(/[".repeat(60000);
    const start = performance.now();
    const states = computeLineStates([evil, "const t = `open", "still"], "ts");
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `用了 ${Math.round(ms)} ms`);
    assert.deepEqual(Array.from(states), [0, 0, 2]);
    // 超长行不改变状态：前面开着的块注释照样延续到它后面
    assert.deepEqual(Array.from(computeLineStates(["/* open", evil, "x */ const a = 1;", "const b = 2;"], "ts")), [0, 1, 1, 0]);
  });

  it("围栏语言名只认表里自己的键，constructor / __proto__ 这类回纯文本", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"])
      assert.equal(resolveFenceLanguage(name), "plain", name);
    assert.equal(resolveFenceLanguage(" TypeScript "), "ts");
  });
});
