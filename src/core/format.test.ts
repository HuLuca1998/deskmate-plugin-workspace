import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildBreadcrumbs, formatBytes, formatRelativeTime, isPreviewImage } from "./format.ts";
import { readSettings } from "./settings.ts";

describe("format 与 settings 工具函数", () => {
  it("buildBreadcrumbs 拆出每段路径与父目录", () => {
    const segs = buildBreadcrumbs("src/core/tree.ts");
    assert.deepEqual(segs, [
      { name: "src", path: "src", parentDir: "", isLast: false },
      { name: "core", path: "src/core", parentDir: "src", isLast: false },
      { name: "tree.ts", path: "src/core/tree.ts", parentDir: "src/core", isLast: true },
    ]);
  });

  it("isPreviewImage 只把位图当作图片，SVG/HTML 按源码看", () => {
    assert.equal(isPreviewImage("assets/logo.png"), true);
    assert.equal(isPreviewImage("photo.WEBP"), true);
    assert.equal(isPreviewImage("icon.svg"), false);
    assert.equal(isPreviewImage("index.html"), false);
  });

  it("formatBytes 与 formatRelativeTime 输出稳定可读", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KB");
    assert.equal(formatRelativeTime(1000, 1020), "刚刚");
    assert.equal(formatRelativeTime(1000, 1000 + 7200), "2 小时前");
  });

  it("readSettings 缺省和非法类型回退默认值", () => {
    assert.deepEqual(readSettings(undefined), {
      showIgnored: false,
      showHidden: true,
      wordWrap: false,
    });
    assert.deepEqual(readSettings({ showIgnored: true, showHidden: "yes", wordWrap: true }), {
      showIgnored: true,
      showHidden: true,
      wordWrap: true,
    });
  });
});
