import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBreadcrumbs,
  formatApiError,
  formatBytes,
  formatCount,
  formatRelativeTime,
  formatRenamePaths,
  isPreviewImage,
  splitFileNameForEllipsis,
  splitPathForMiddleEllipsis,
} from "./format.ts";
import { readSettings } from "./settings.ts";

describe("format 与 settings 工具函数", () => {
  it("formatCount 统一处理分组真数、999+/99+ 上限、筛选 M/N 与部分加载最近 N 条", () => {
    assert.equal(formatCount(0), "0");
    assert.equal(formatCount(-5), "0");
    assert.equal(formatCount(42), "42");
    assert.equal(formatCount(999), "999");
    assert.equal(formatCount(1000), "999+");
    assert.equal(formatCount(99, { cap: 99 }), "99");
    assert.equal(formatCount(100, { cap: 99 }), "99+");
    assert.equal(formatCount(8, { total: 120 }), "8 / 120");
    assert.equal(formatCount(12, { total: 2400 }), "12 / 999+");
    assert.equal(formatCount(50, { partial: true }), "最近 50 条");
    assert.equal(formatCount(1500, { partial: true }), "最近 999+ 条");
  });

  it("splitFileNameForEllipsis 为超长文件名保留扩展名或尾部，短文件名不拆分", () => {
    assert.deepEqual(splitFileNameForEllipsis("index.ts"), { head: "index.ts", tail: "" });
    assert.deepEqual(splitFileNameForEllipsis("very-long-service-controller.test.ts"), {
      head: "very-long-service-controller",
      tail: ".test.ts",
    });
    assert.deepEqual(splitFileNameForEllipsis("DockerfileProductionRelease"), {
      head: "DockerfileProductionRel",
      tail: "ease",
    });
  });

  it("splitPathForMiddleEllipsis 与 formatRenamePaths 正确支持路径中间截断与改名展示", () => {
    assert.deepEqual(splitPathForMiddleEllipsis("server/src/plugins/sdk-types.ts"), {
      head: "server/src/plugins",
      tail: "/sdk-types.ts",
    });
    assert.deepEqual(splitPathForMiddleEllipsis("src/very-long-service-controller-handler.test.ts"), {
      head: "src/very-long-service-controller-handler",
      tail: ".test.ts",
    });
    assert.deepEqual(splitPathForMiddleEllipsis("README.md"), { head: "README.md", tail: "" });

    assert.deepEqual(formatRenamePaths("src/ui/old-name.ts", "src/ui/new-name.ts"), {
      prefix: "src/ui",
      oldPart: "old-name.ts",
      newPart: "new-name.ts",
      full: "src/ui/old-name.ts → src/ui/new-name.ts",
    });
    assert.deepEqual(formatRenamePaths("old/a.ts", "new/b.ts"), {
      prefix: "",
      oldPart: "old/a.ts",
      newPart: "new/b.ts",
      full: "old/a.ts → new/b.ts",
    });
  });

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
    // 进位边界：四舍五入后到了 1024 的升一级，不写「1024.0 KB」
    assert.equal(formatBytes(1024 * 1024 - 1), "1.00 MB");
    assert.equal(formatBytes(1024 * 1024 * 1024 - 1), "1.00 GB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(5 * 1024 * 1024), "5.00 MB");
    // 坏时间不写「NaN 年前」；360～364 天不写「12 个月前」
    assert.equal(formatRelativeTime(Number.NaN, 5000), "");
    assert.equal(formatRelativeTime(0, 364 * 86400), "11 个月前");
    assert.equal(formatRelativeTime(0, 365 * 86400), "1 年前");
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

  it("formatApiError 把错误码与 err.xxx 词条键映射成自然中文", () => {
    assert.match(formatApiError({ message: "err.git.timeout" }), /没有在限定时间内完成/);
    // 没权限、项目没了：各有各的说法，不落到「操作失败，请稍后重试」
    assert.equal(formatApiError({ code: 40301, message: "err.workspace.denied" }), "没有权限读取这个文件或目录。");
    assert.equal(formatApiError({ message: "err.workspace.denied" }), "没有权限读取这个文件或目录。");
    assert.match(formatApiError({ code: 40404, message: "err.chat.projectNotFound" }), /项目已经不在/);
    assert.equal(
      formatApiError({ code: 50211, message: "err.git.failed", params: { detail: "bad revision" } }),
      "Git 命令执行失败，请检查仓库状态后重试。（bad revision）",
    );
    assert.equal(formatApiError({ message: "err.workspace.unknownFuture" }, "兜底提示"), "兜底提示");
  });
});
