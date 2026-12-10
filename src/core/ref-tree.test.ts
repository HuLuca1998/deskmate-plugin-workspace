import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceRef, WorkspaceStash, WorkspaceWorktree } from "../sdk/deskmate.ts";
import {
  defaultExpandedRefIds,
  flattenRefTree,
  formatAheadBehind,
  SECTION_IDS,
  toggleRefNode,
} from "./ref-tree.ts";

const mkRef = (name: string, opts: Partial<WorkspaceRef> = {}): WorkspaceRef => ({
  name,
  remote: false,
  oid: "1234567890abcdef",
  current: false,
  ...opts,
});

describe("Git 引用树（共用 tree.ts 路径前缀树与单孩子合并）", () => {
  it("按 `/` 分段成树，单孩子目录链合并为一行，折叠目录显示真实分支数", () => {
    const refs: WorkspaceRef[] = [
      mkRef("main", { upstream: "origin/main", ahead: 0, behind: 0 }),
      mkRef("feat/login/oauth", { current: true, upstream: "origin/feat/login/oauth", ahead: 2, behind: 1 }),
      mkRef("feat/login/sso"),
      mkRef("release/2026/q4/rc1"),
      mkRef("origin/main", { remote: true }),
      mkRef("origin/feat/ui", { remote: true }),
    ];

    const expanded = defaultExpandedRefIds(refs);
    // 当前分支 feat/login/oauth 的祖先默认展开
    assert.equal(expanded.has(SECTION_IDS.local), true);
    assert.equal(expanded.has("local:feat"), true);
    assert.equal(expanded.has("local:feat/login"), true);

    const flat = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    // feat -> login 只有一个子目录且无直接叶子，合并成 feat/login；release -> 2026 -> q4 合并成 release/2026/q4 且折叠带计数 1
    const labels = flat.rows.map((r) => [r.kind, r.label, r.depth, r.kind === "folder" ? r.leafCount : r.kind === "section" ? r.count : undefined]);
    assert.deepEqual(labels, [
      ["section", "本地分支", 0, 4],
      ["folder", "feat/login", 1, 2],
      ["branch", "oauth", 2, undefined],
      ["branch", "sso", 2, undefined],
      ["folder", "release/2026/q4", 1, 1],
      ["branch", "main", 1, undefined],
      ["section", "远程分支", 0, 2],
      ["section", "工作树", 0, 0],
      ["section", "Stash", 0, 0],
    ]);

    // 有上游且 ahead/behind 非零才显示 ↓N ↑M；main 的 0/0 不写
    const oauthRow = flat.rows.find((r) => r.kind === "branch" && r.fullName === "feat/login/oauth");
    const mainRow = flat.rows.find((r) => r.kind === "branch" && r.fullName === "main");
    assert.equal(oauthRow?.kind === "branch" ? oauthRow.abLabel : undefined, "↓1 ↑2");
    assert.equal(mainRow?.kind === "branch" ? mainRow.abLabel : undefined, undefined);
  });

  it("远程分支先按远程名分组，折叠压缩链一次全部收起或展开", () => {
    const refs: WorkspaceRef[] = [
      mkRef("origin/feat/a", { remote: true }),
      mkRef("origin/feat/b", { remote: true }),
      mkRef("upstream/main", { remote: true }),
    ];
    const expanded = new Set<string>([SECTION_IDS.remote]);
    const step1 = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    const originFeat = step1.rows.find((r) => r.kind === "folder" && r.label === "origin/feat");
    assert.ok(originFeat && originFeat.kind === "folder");
    assert.equal(originFeat.leafCount, 2);
    assert.deepEqual(originFeat.compactIds, ["remote:origin", "remote:origin/feat"]);

    // 一次点击展开整条压缩链
    toggleRefNode(expanded, originFeat);
    const step2 = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    assert.ok(step2.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/a"));
    assert.ok(step2.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/b"));

    // 再点一次同时折叠整条链
    toggleRefNode(expanded, originFeat);
    const step3 = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    assert.equal(step3.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/a"), false);
  });

  it("筛选自动展开命中路径并返回准确的 matchedItems / totalItems，且不破坏原 expanded 集合", () => {
    const refs: WorkspaceRef[] = [
      mkRef("main", { current: true }),
      mkRef("feat/pay/alipay"),
      mkRef("origin/feat/pay/wechat", { remote: true }),
    ];
    const worktrees: WorkspaceWorktree[] = [
      { name: "repo-main", current: true, branch: "main", detached: false, bare: false, locked: false, prunable: false },
    ];
    const stashes: WorkspaceStash[] = [
      { ref: "stash@{0}", oid: "abcdef1234567", time: 1700000000, subject: "WIP pay fix" },
    ];
    const expanded = new Set<string>(); // 全折叠态

    const filtered = flattenRefTree({ refs, worktrees, stashes, expanded, filter: "pay" });
    assert.equal(filtered.filtering, true);
    assert.equal(filtered.totalItems, 5);
    assert.equal(filtered.matchedItems, 3);
    assert.equal(expanded.size, 0); // 绝不污染原展开集合
    assert.ok(filtered.rows.some((r) => r.kind === "branch" && r.fullName === "feat/pay/alipay"));
    assert.ok(filtered.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/pay/wechat"));
    assert.ok(filtered.rows.some((r) => r.kind === "stash" && r.label === "stash@{0}"));
  });

  it("formatAheadBehind 两项全为 0 时返回空串", () => {
    assert.equal(formatAheadBehind(0, 0), "");
    assert.equal(formatAheadBehind(undefined, undefined), "");
    assert.equal(formatAheadBehind(3, 0), "↓0 ↑3");
    assert.equal(formatAheadBehind(0, 2), "↓2 ↑0");
  });

  it("viewingRowId 独立标记正在看的分支与折叠父目录，与当前检出态互不混淆", () => {
    const refs: WorkspaceRef[] = [
      mkRef("main", { current: true }),
      mkRef("feat/alpha/one"),
      mkRef("origin/release/v1", { remote: true }),
    ];
    const expanded = new Set<string>([SECTION_IDS.local, SECTION_IDS.remote]);
    const flat = flattenRefTree({
      refs,
      worktrees: [],
      stashes: [],
      expanded,
      viewingRowId: "remote:ref:origin/release/v1",
    });
    const mainRow = flat.rows.find((r) => r.kind === "branch" && r.fullName === "main");
    const remoteFolder = flat.rows.find((r) => r.kind === "folder" && r.section === "remote");
    assert.ok(mainRow && mainRow.kind === "branch");
    assert.equal(mainRow.ref.current, true);
    assert.equal(mainRow.viewing, false);
    assert.ok(remoteFolder && remoteFolder.kind === "folder");
    assert.equal(remoteFolder.hasCurrent, false);
    assert.equal(remoteFolder.hasViewing, true);
  });

  it("2000 条分支构造与扁平化性能达标（< 50ms）", () => {
    const refs: WorkspaceRef[] = [mkRef("main", { current: true })];
    for (let i = 0; i < 1999; i++) {
      refs.push(mkRef(`feat/group-${i % 40}/task-${i}`, { remote: i >= 1000 }));
    }
    const t0 = performance.now();
    const expanded = new Set<string>([SECTION_IDS.local, SECTION_IDS.remote]);
    const res = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    const dt = performance.now() - t0;
    assert.equal(res.totalItems, 2000);
    assert.ok(dt < 50, `expected <50ms, got ${dt.toFixed(1)}ms`);
  });
});
