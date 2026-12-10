import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceCommit, WorkspaceRef } from "../sdk/deskmate.ts";
import {
  defaultGitLayout,
  DETAIL_SPLIT_MAX,
  DETAIL_SPLIT_MIN,
  filterLoadedCommits,
  formatCommitTimestamp,
  indexRefsByOid,
  parseGitLayoutState,
  REFS_WIDTH_MAX,
  REFS_WIDTH_MIN,
  resolveEffectiveWidths,
  RIGHT_WIDTH_MAX,
} from "./git-layout.ts";

describe("git-layout 布局持久化、分隔缝收敛与提交筛选", () => {
  it("parseGitLayoutState 安全裁剪越界尺寸并忽略非法字段", () => {
    assert.deepEqual(parseGitLayoutState(null), defaultGitLayout());
    assert.deepEqual(
      parseGitLayoutState({
        refsWidth: 50,
        rightWidth: 9999,
        detailSplit: 0.05,
        refsCollapsed: true,
        detailCollapsed: "yes",
      }),
      {
        refsWidth: REFS_WIDTH_MIN,
        rightWidth: RIGHT_WIDTH_MAX,
        detailSplit: DETAIL_SPLIT_MIN,
        refsCollapsed: true,
        detailCollapsed: false,
      },
    );
    assert.equal(parseGitLayoutState({ refsWidth: 9999 }).refsWidth, REFS_WIDTH_MAX);
    assert.equal(parseGitLayoutState({ detailSplit: 0.99 }).detailSplit, DETAIL_SPLIT_MAX);
  });

  it("resolveEffectiveWidths 在窄窗口按比例收敛左右栏，收起分支树时释放全部左侧宽度", () => {
    const layout = { refsWidth: 300, rightWidth: 400, detailSplit: 0.6, refsCollapsed: false, detailCollapsed: false };
    // 宽屏直接保留记忆宽度
    assert.deepEqual(resolveEffectiveWidths(layout, 1200), { refsWidth: 300, rightWidth: 400 });
    // 800px 较窄时按比例压缩保证中间留出空间
    const narrow = resolveEffectiveWidths(layout, 800);
    assert.ok(narrow.refsWidth < 300 && narrow.rightWidth < 400);
    // 分支树收起后 refsWidth = 0
    const collapsed = resolveEffectiveWidths({ ...layout, refsCollapsed: true }, 900);
    assert.equal(collapsed.refsWidth, 0);
    assert.equal(collapsed.rightWidth, 400);
  });

  it("filterLoadedCommits 按说明、作者与哈希过滤，indexRefsByOid 当前分支优先排序", () => {
    const commits: WorkspaceCommit[] = [
      { oid: "abcdef123456", parents: [], author: "Alice", email: "a@x.com", time: 1700000000, subject: "feat: 分支右键菜单" },
      { oid: "998877665544", parents: [], author: "Bob", email: "b@x.com", time: 1700000100, subject: "fix: 推送确认" },
    ];
    assert.equal(filterLoadedCommits(commits, "").length, 2);
    assert.deepEqual(filterLoadedCommits(commits, "右键").map((c) => c.oid), ["abcdef123456"]);
    assert.deepEqual(filterLoadedCommits(commits, "998877").map((c) => c.oid), ["998877665544"]);
    assert.deepEqual(filterLoadedCommits(commits, "bob").map((c) => c.oid), ["998877665544"]);

    const refs: WorkspaceRef[] = [
      { name: "origin/main", remote: true, oid: "abcdef123456", current: false },
      { name: "feat/x", remote: false, oid: "abcdef123456", current: false },
      { name: "main", remote: false, oid: "abcdef123456", current: true },
    ];
    const idx = indexRefsByOid(refs);
    assert.deepEqual(idx.get("abcdef123456")?.map((r) => r.name), ["main", "feat/x", "origin/main"]);
  });

  it("formatCommitTimestamp 输出固定长度 YYYY/MM/DD HH:mm 格式", () => {
    const formatted = formatCommitTimestamp(1700000000);
    assert.match(formatted, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
    assert.equal(formatCommitTimestamp(0), "");
  });
});
