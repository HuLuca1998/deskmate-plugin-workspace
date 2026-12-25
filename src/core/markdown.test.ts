import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveFenceLanguage } from "./highlight.ts";
import {
  anchorTarget,
  exceedsRichPreviewLimit,
  headingAnchor,
  inlineText,
  isMarkdownFile,
  MD_MAX_BYTES,
  MD_MAX_LINES,
  MD_MAX_NEST,
  parseInline,
  parseMarkdown,
  resolveMdHref,
  type MdBlock,
} from "./markdown.ts";

describe("Markdown 文件识别、限额与相对链接解析", () => {
  it("识别 .md / .mdx 与 2 MiB / 5 万行退回纯文本边界", () => {
    assert.equal(isMarkdownFile("docs/adr-022.md"), true);
    assert.equal(isMarkdownFile("guide.MDX"), true);
    assert.equal(isMarkdownFile("src/main.ts"), false);

    assert.equal(exceedsRichPreviewLimit(MD_MAX_LINES, MD_MAX_BYTES), false);
    assert.equal(exceedsRichPreviewLimit(MD_MAX_LINES + 1, 100), true);
    assert.equal(exceedsRichPreviewLimit(100, MD_MAX_BYTES + 1), true);
  });

  it("resolveMdHref 正确解析项目内相对路径、行号、锚点与拦截越界外链", () => {
    assert.deepEqual(resolveMdHref("docs/rules/06-ui.md", "../adr-022.md"), {
      kind: "internal",
      path: "docs/adr-022.md",
    });
    assert.deepEqual(resolveMdHref("docs/adr-022.md", "../server/src/a.ts#L42"), {
      kind: "internal",
      path: "server/src/a.ts",
      line: 42,
    });
    assert.deepEqual(resolveMdHref("docs/adr-022.md", "product.md:18"), {
      kind: "internal",
      path: "docs/product.md",
      line: 18,
    });
    assert.deepEqual(resolveMdHref("README.md", "#section-1"), {
      kind: "anchor",
      id: "section-1",
    });
    assert.deepEqual(resolveMdHref("README.md", "https://example.com/a"), {
      kind: "external",
      url: "https://example.com/a",
    });
    // 越出项目根的路径不得作为内部路径放行
    assert.equal(resolveMdHref("docs/a.md", "../../etc/passwd").kind, "external");
  });
});

describe("Markdown 块级与行内零依赖解析", () => {
  it("解析标题、段落、代码块、引用、任务列表、表格与分割线", () => {
    const md = [
      "# 主标题",
      "",
      "一段包含 **粗体**、*斜体*、`inline_code` 与 [相对文档](./b.md) 和 [外链](https://example.com) 的正文。",
      "",
      "> 引用第一行",
      "> > 嵌套引用",
      "",
      "- [x] 已完成任务",
      "- [ ] 待办任务",
      "  - 子列表项",
      "",
      "| 列A | 列B |",
      "| :--- | ---: |",
      "| 1 | `ok` |",
      "",
      "```typescript",
      "const x = 1;",
      "```",
      "",
      "---",
    ].join("\n");

    const blocks = parseMarkdown(md);
    assert.equal(blocks[0]?.type, "heading");
    if (blocks[0]?.type === "heading") assert.equal(blocks[0].level, 1);

    assert.equal(blocks[1]?.type, "paragraph");
    assert.equal(blocks[2]?.type, "blockquote");
    if (blocks[2]?.type === "blockquote") {
      assert.equal(blocks[2].blocks[1]?.type, "blockquote");
    }

    assert.equal(blocks[3]?.type, "list");
    if (blocks[3]?.type === "list") {
      assert.equal(blocks[3].ordered, false);
      assert.equal(blocks[3].items[0]?.checked, true);
      assert.equal(blocks[3].items[1]?.checked, false);
      assert.equal(blocks[3].items[1]?.children[0]?.type, "list");
    }

    assert.equal(blocks[4]?.type, "table");
    if (blocks[4]?.type === "table") {
      assert.deepEqual(blocks[4].aligns, ["left", "right"]);
      assert.equal(blocks[4].headers.length, 2);
      assert.equal(blocks[4].rows.length, 1);
    }

    assert.equal(blocks[5]?.type, "code");
    if (blocks[5]?.type === "code") {
      assert.equal(blocks[5].lang, "typescript");
      assert.equal(resolveFenceLanguage(blocks[5].lang), "ts");
      assert.deepEqual(blocks[5].lines, ["const x = 1;"]);
    }

    assert.equal(blocks[6]?.type, "hr");
  });

  it("行内解析不误伤蛇形标识符，正确识别图片与嵌套加粗链接", () => {
    const tokens = parseInline("变量 foo_bar_baz 与 ![图示](./img/a.png) 和 ***重要***");
    assert.equal(tokens.some((t) => t.type === "em"), false);
    const img = tokens.find((t) => t.type === "image");
    assert.deepEqual(img, { type: "image", alt: "图示", src: "./img/a.png" });
    const strong = tokens.find((t) => t.type === "strong");
    assert.equal(strong?.type, "strong");
    if (strong?.type === "strong") {
      assert.equal(strong.children[0]?.type, "em");
    }
  });
});

describe("Markdown：仓库里的文件不可信，怪输入不能卡住、不能抛错、不能变成可执行的链接", () => {
  const timed = (fn: () => unknown): number => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };

  it("几万个没配上对的 *、[、![、反引号：一遍扫完（以前是平方级，120 KB 要 4 秒多）", () => {
    for (const unit of ["*a ", "[ ", "![", "_a ", "`a ", "**a ", "[x](", "~~a "]) {
      const ms = timed(() => parseInline(unit.repeat(40000)));
      assert.ok(ms < 1500, `${JSON.stringify(unit)} × 40000 用了 ${Math.round(ms)} ms`);
    }
    // 2 万行、每行一个没闭合的 [ 的大段落
    const ms = timed(() => parseMarkdown(Array.from({ length: 20000 }, (_, i) => `line ${i} [open`).join("\n")));
    assert.ok(ms < 1500, `大段落用了 ${Math.round(ms)} ms`);
  });

  it("# 开头、后面一长串空格再跟一个字；竖线行后面跟一长串空格：不再回溯", () => {
    const heading = `# a${" ".repeat(20000)}b`;
    assert.ok(timed(() => parseMarkdown(`${heading}\n${heading}`)) < 1000);
    assert.ok(timed(() => parseMarkdown(`a | b\n${" ".repeat(50000)}\nc`)) < 1000);
  });

  it(`套得再深也不抛错：超过 ${MD_MAX_NEST} 层的当普通文字`, () => {
    const quote = parseMarkdown(`${">".repeat(12000)} deep`);
    assert.equal(quote[0]?.type, "blockquote");
    let depth = 0;
    let block: MdBlock | undefined = quote[0];
    while (block?.type === "blockquote") {
      depth++;
      block = block.blocks[0];
    }
    assert.equal(depth, MD_MAX_NEST + 1);
    const nested = `${"[".repeat(5000)}x${"](y)".repeat(5000)}`;
    assert.doesNotThrow(() => parseInline(nested));
    assert.doesNotThrow(() => parseInline(`${"*a ".repeat(3000)}${"b* ".repeat(3000)}`));
    // 正常深度不受影响
    const three = parseInline("[**_x_**](a.md)");
    assert.equal(three[0]?.type, "link");
  });

  it("标题：结尾的 # 前面有空白才算收尾，「# C#」不丢字；七个 # 不是标题", () => {
    const text = (md: string) => {
      const b = parseMarkdown(md)[0];
      return b?.type === "heading" ? b.inlines.map((n) => ("text" in n ? n.text : "")).join("") : null;
    };
    assert.equal(text("# C#"), "C#");
    assert.equal(text("## 标题 ##"), "标题");
    assert.equal(text("# a  #  "), "a");
    assert.equal(text("#"), "");
    assert.equal(text("####### 七个"), null);
    assert.equal(text("#没有空格"), null);
  });

  it("表格：分隔行每列一个 - 就认；一行带竖线的字下面跟一条分割线不是表格", () => {
    const short = parseMarkdown("| a | b |\n| - | - |\n| 1 | 2 |")[0];
    assert.equal(short?.type, "table");
    const aligned = parseMarkdown("|a|b|\n|:-:|--|\n|1|2|")[0];
    assert.deepEqual(aligned?.type === "table" ? aligned.aligns : null, ["center", null]);
    assert.deepEqual(parseMarkdown("a | b\n---\nc").map((b) => b.type), ["paragraph", "hr", "paragraph"]);
    // 带竖线的分隔行列数对不上的照旧宽容
    assert.equal(parseMarkdown("| a | b | c |\n| --- | --- |")[0]?.type, "table");
  });

  it("javascript:、data:、file:// 这类地址一律算外链（界面不给点），不当成项目里的文件", () => {
    for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "blob:https://x/y", "//evil.example/x", "about:blank"])
      assert.equal(resolveMdHref("docs/a.md", href).kind, "external", href);
  });
});

describe("Markdown 标题锚点", () => {
  it("重名的标题各有各的锚点；强调、链接套几层都取得到字；链接里转义过的锚点先解码", () => {
    const counts = new Map<string, number>();
    const h = (md: string) => {
      const b = parseMarkdown(md)[0];
      return b?.type === "heading" ? headingAnchor(b.inlines, counts) : null;
    };
    assert.equal(h("# 安装"), "安装");
    assert.equal(h("## 安装"), "安装-1");
    assert.equal(h("## 安装"), "安装-2");
    assert.equal(h("# **_粗斜_** 和 [链接 `x`](a.md)"), "粗斜-和-链接-x");
    assert.equal(h("# Hello, World!"), "hello-world");
    assert.equal(inlineText(parseInline("a **b _c_** ![图](x.png)")), "a b c 图");
    assert.equal(anchorTarget("%E5%AE%89%E8%A3%85"), "安装");
    assert.equal(anchorTarget("Hello-World"), "hello-world");
    assert.equal(anchorTarget("%E5%AE"), "%e5%ae", "不是合法的转义就按原样找");
  });
});
