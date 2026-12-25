import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceRef, WorkspaceStash, WorkspaceWorktree } from "../sdk/deskmate.ts";
import {
  defaultExpandedRefIds,
  flattenRefTree,
  formatAheadBehind,
  HEAD_ROW_ID,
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

describe("Git 引用树（照 GoLand：HEAD 行、↙/↗ 计数、远程默认分支标星、单孩子合并）", () => {
  it("含顶行 HEAD (当前分支)、按 `/` 分段并合并单孩子链、远程默认分支标星", () => {
    const refs: WorkspaceRef[] = [
      mkRef("main", { upstream: "origin/main", ahead: 0, behind: 0 }),
      mkRef("feat/login/oauth", { current: true, upstream: "origin/feat/login/oauth", ahead: 2, behind: 1 }),
      mkRef("feat/login/sso"),
      mkRef("release/2026/q4/rc1"),
      mkRef("origin/main", { remote: true }),
      mkRef("origin/feat/ui", { remote: true }),
    ];

    const expanded = defaultExpandedRefIds(refs);
    assert.equal(expanded.has(SECTION_IDS.local), true);
    assert.equal(expanded.has(SECTION_IDS.remote), true);
    assert.equal(expanded.has("local:feat"), true);
    assert.equal(expanded.has("local:feat/login"), true);

    const flat = flattenRefTree({ refs, worktrees: [], stashes: [], expanded, viewingIsCurrent: true });
    const labels = flat.rows.map((r) => [r.kind, r.label, r.depth, r.kind === "folder" ? r.leafCount : r.kind === "section" ? r.count : undefined]);
    assert.deepEqual(labels, [
      ["head", "HEAD (当前分支)", 0, undefined],
      ["section", "本地", 0, 4],
      ["branch", "main", 1, undefined],
      ["folder", "feat/login", 1, 2],
      ["branch", "oauth", 2, undefined],
      ["branch", "sso", 2, undefined],
      ["folder", "release/2026/q4", 1, 1],
      ["section", "远程", 0, 2],
      ["folder", "origin", 1, 2],
      ["branch", "main", 2, undefined],
      ["folder", "feat", 2, 1],
      ["section", "工作树", 0, 0],
      ["section", "Stash", 0, 0],
    ]);

    const oauthRow = flat.rows.find((r) => r.kind === "branch" && r.fullName === "feat/login/oauth");
    const mainRow = flat.rows.find((r) => r.kind === "branch" && r.fullName === "main");
    const remoteMain = flat.rows.find((r) => r.kind === "branch" && r.fullName === "origin/main");
    assert.equal(oauthRow?.kind === "branch" ? oauthRow.abLabel : undefined, "↙ 1 ↗ 2");
    assert.equal(mainRow?.kind === "branch" ? mainRow.abLabel : undefined, undefined);
    assert.equal(remoteMain?.kind === "branch" ? remoteMain.starred : false, true);
    assert.equal(flat.rows[0]?.id, HEAD_ROW_ID);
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

    toggleRefNode(expanded, originFeat);
    const step2 = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    assert.ok(step2.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/a"));
    assert.ok(step2.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/b"));

    toggleRefNode(expanded, originFeat);
    const step3 = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    assert.equal(step3.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/a"), false);
  });

  it("toggleRefNode 和画的时候一个口径：展开状态里只剩链尾（行画成收起）时，点一下就是展开", () => {
    const refs: WorkspaceRef[] = [mkRef("main", { current: true }), mkRef("origin/feat/a", { remote: true }), mkRef("origin/feat/b", { remote: true })];
    // 存下来的状态里只有链尾 remote:origin/feat，没有 remote:origin
    const expanded = new Set<string>([SECTION_IDS.remote, "remote:origin/feat"]);
    const folder = flattenRefTree({ refs, worktrees: [], stashes: [], expanded }).rows.find((r) => r.kind === "folder");
    assert.ok(folder && folder.kind === "folder");
    assert.equal(folder.expanded, false);
    assert.equal(toggleRefNode(expanded, folder), true);
    assert.ok(flattenRefTree({ refs, worktrees: [], stashes: [], expanded }).rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/a"));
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
    const expanded = new Set<string>();

    const filtered = flattenRefTree({ refs, worktrees, stashes, expanded, filter: "pay" });
    assert.equal(filtered.filtering, true);
    assert.equal(filtered.totalItems, 5);
    assert.equal(filtered.matchedItems, 3);
    assert.equal(expanded.size, 0);
    assert.ok(filtered.rows.some((r) => r.kind === "branch" && r.fullName === "feat/pay/alipay"));
    assert.ok(filtered.rows.some((r) => r.kind === "branch" && r.fullName === "origin/feat/pay/wechat"));
    assert.ok(filtered.rows.some((r) => r.kind === "stash" && r.label === "stash@{0}"));
  });

  it("formatAheadBehind 按 GoLand 输出 ↙/↗，全为 0 返回空串", () => {
    assert.equal(formatAheadBehind(0, 0), "");
    assert.equal(formatAheadBehind(undefined, undefined), "");
    assert.equal(formatAheadBehind(3, 0), "↗ 3");
    assert.equal(formatAheadBehind(0, 44), "↙ 44");
    assert.equal(formatAheadBehind(2, 5), "↙ 5 ↗ 2");
  });

  it("viewingRowId、selectedRowIds 与 busyBranches 相互独立不混淆", () => {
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
      selectedRowIds: new Set(["local:ref:main"]),
      busyBranches: new Set(["main"]),
    });
    const mainRow = flat.rows.find((r) => r.kind === "branch" && r.fullName === "main");
    const remoteFolder = flat.rows.find((r) => r.kind === "folder" && r.section === "remote");
    assert.ok(mainRow && mainRow.kind === "branch");
    assert.equal(mainRow.ref.current, true);
    assert.equal(mainRow.viewing, false);
    assert.equal(mainRow.selected, true);
    assert.equal(mainRow.busy, true);
    assert.ok(remoteFolder && remoteFolder.kind === "folder");
    assert.equal(remoteFolder.hasCurrent, false);
    assert.equal(remoteFolder.hasViewing, true);
  });

  it("2000 条分支构造与扁平化是线性的（上限放得很宽：防的是退化成平方级，不是量毫秒——机器忙的时候 50ms 会误报）", () => {
    const refs: WorkspaceRef[] = [mkRef("main", { current: true })];
    for (let i = 0; i < 1999; i++) {
      refs.push(mkRef(`feat/group-${i % 40}/task-${i}`, { remote: i >= 1000 }));
    }
    const t0 = performance.now();
    const expanded = new Set<string>([SECTION_IDS.local, SECTION_IDS.remote]);
    const res = flattenRefTree({ refs, worktrees: [], stashes: [], expanded });
    const dt = performance.now() - t0;
    assert.equal(res.totalItems, 2000);
    assert.ok(dt < 1000, `expected <1000ms, got ${dt.toFixed(1)}ms`);
  });
});
