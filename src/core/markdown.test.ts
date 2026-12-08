import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveFenceLanguage } from "./highlight.ts";
import {
  exceedsRichPreviewLimit,
  isMarkdownFile,
  MD_MAX_BYTES,
  MD_MAX_LINES,
  parseInline,
  parseMarkdown,
  resolveMdHref,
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
