import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceCommit, WorkspaceNumstat, WorkspaceRef, WorkspaceWorktree } from "../sdk/deskmate.ts";
import {
  classifyCommitKind,
  compareBranchCommits,
  formatBranchCompareLabel,
  historyTargetFromRef,
  historyTargetFromWorktree,
  isSameHistoryTarget,
  isValidCommitOid,
  SEARCH_AUTO_PAGES_MAX,
  shouldAutoContinueSearch,
  resolveViewingRowId,
  resolveViewingTarget,
  shouldAutoLoadMore,
  summarizeCommitFiles,
} from "./branch-history.ts";

const mkCommit = (oid: string, parents: string[] = []): WorkspaceCommit => ({
  oid,
  parents,
  author: "dev",
  email: "dev@example.com",
  time: 1700000000,
  subject: `commit ${oid}`,
});

describe("branch-history 纯逻辑", () => {
  it("isValidCommitOid 严格校验 7~64 位小写十六进制（sha256 仓库的全哈希是 64 位）", () => {
    assert.equal(isValidCommitOid("a1b2c3d"), true);
    assert.equal(isValidCommitOid("0123456789abcdef0123456789abcdef01234567"), true);
    assert.equal(isValidCommitOid("a1b2c3"), false); // 6 位不够
    assert.equal(isValidCommitOid("A1B2C3D"), false); // 大写拒绝
    assert.equal(isValidCommitOid("-abc1234"), false); // 防选项注入
    assert.equal(isValidCommitOid("a".repeat(64)), true); // sha256
    assert.equal(isValidCommitOid("a".repeat(65)), false); // 65 位超长
    assert.equal(isValidCommitOid("main"), false);
    assert.equal(isValidCommitOid(undefined), false);
  });

  it("historyTargetFromRef 与 historyTargetFromWorktree 正确归一化当前项和游离工作树", () => {
    const curRef: WorkspaceRef = { name: "main", remote: false, oid: "1111111", current: true };
    const otherRef: WorkspaceRef = { name: "feat/a", remote: false, oid: "2222222", current: false };
    const remoteRef: WorkspaceRef = { name: "origin/main", remote: true, oid: "1111111", current: false };

    assert.equal(historyTargetFromRef(curRef), null);
    assert.deepEqual(historyTargetFromRef(otherRef), { kind: "branch", ref: "feat/a", label: "feat/a", remote: false });
    assert.deepEqual(historyTargetFromRef(remoteRef), { kind: "branch", ref: "origin/main", label: "origin/main", remote: true });

    const curWt: WorkspaceWorktree = { name: "repo", current: true, branch: "main", detached: false, bare: false, locked: false, prunable: false };
    const branchWt: WorkspaceWorktree = { name: "wt-a", current: false, branch: "feat/a", head: "2222222", detached: false, bare: false, locked: false, prunable: false };
    const detachedWt: WorkspaceWorktree = { name: "wt-det", current: false, head: "abcdef123456", detached: true, bare: false, locked: false, prunable: false };
    const bareWt: WorkspaceWorktree = { name: "bare", current: false, detached: false, bare: true, locked: false, prunable: false };

    assert.equal(historyTargetFromWorktree(curWt), null);
    assert.deepEqual(historyTargetFromWorktree(branchWt), { kind: "worktree", name: "wt-a", ref: "feat/a", label: "feat/a", detached: false });
    assert.deepEqual(historyTargetFromWorktree(detachedWt), { kind: "worktree", name: "wt-det", ref: "abcdef123456", label: "wt-det @ abcdef1", detached: true });
    assert.equal(historyTargetFromWorktree(bareWt), "unavailable");
    assert.equal(isSameHistoryTarget(historyTargetFromRef(otherRef), { kind: "branch", ref: "feat/a", label: "feat/a", remote: false }), true);
    assert.equal(isSameHistoryTarget(historyTargetFromRef(otherRef), historyTargetFromRef(remoteRef)), false);
  });

  it("resolveViewingTarget 在 1.9、分支已删或回到当前分支时安全回退 null", () => {
    const refs: WorkspaceRef[] = [
      { name: "main", remote: false, oid: "1111111", current: true },
      { name: "feat/a", remote: false, oid: "2222222", current: false },
      { name: "origin/main", remote: true, oid: "1111111", current: false },
    ];
    const wts: WorkspaceWorktree[] = [
      { name: "wt-det", current: false, head: "abcdef1234", detached: true, bare: false, locked: false, prunable: false },
    ];

    assert.equal(resolveViewingTarget({ viewingRef: "feat/a", viewingKind: "branch", viewingRemote: false }, refs, wts, false), null);
    assert.deepEqual(
      resolveViewingTarget({ viewingRef: "feat/a", viewingKind: "branch", viewingRemote: false }, refs, wts, true),
      { kind: "branch", ref: "feat/a", label: "feat/a", remote: false },
    );
    // 已删分支回退当前
    assert.equal(resolveViewingTarget({ viewingRef: "feat/deleted", viewingKind: "branch" }, refs, wts, true), null);
    // 当前分支归一化为 null
    assert.equal(resolveViewingTarget({ viewingRef: "main", viewingKind: "branch", viewingRemote: false }, refs, wts, true), null);
    // 同名远程分支不会误判为当前本地分支
    assert.deepEqual(
      resolveViewingTarget({ viewingRef: "origin/main", viewingKind: "branch", viewingRemote: true }, refs, wts, true),
      { kind: "branch", ref: "origin/main", label: "origin/main", remote: true },
    );
    // 游离工作树恢复
    assert.deepEqual(
      resolveViewingTarget({ viewingRef: "abcdef1234", viewingKind: "worktree" }, refs, wts, true),
      { kind: "worktree", name: "wt-det", ref: "abcdef1234", label: "wt-det @ abcdef1", detached: true },
    );
  });

  it("compareBranchCommits 准确识别独有提交、落后数，且翻页加载更早提交不误标", () => {
    // 当前分支只加载了前 3 条：c3 -> c2 -> base
    const current = [
      mkCommit("c3", ["c2"]),
      mkCommit("c2", ["base"]),
      mkCommit("base", ["old1"]),
    ];
    // 查看分支已翻页到更早历史：f2 -> f1 -> base -> old1 -> old2（old1/old2 不在 current 窗口内）
    const viewing = [
      mkCommit("f2", ["f1"]),
      mkCommit("f1", ["base"]),
      mkCommit("base", ["old1"]),
      mkCommit("old1", ["old2"]),
      mkCommit("old2", []),
    ];
    const cmp = compareBranchCommits(viewing, current);
    assert.equal(cmp.comparable, true);
    assert.equal(cmp.aheadCount, 2);
    assert.equal(cmp.behindCount, 2);
    assert.deepEqual([...cmp.uniqueOids], ["f2", "f1"]);
    // old1/old2 沿 base.parents 传播为共享，绝不被误标为独有
    assert.equal(cmp.uniqueOids.has("old1"), false);
    assert.equal(cmp.uniqueOids.has("old2"), false);
    assert.equal(formatBranchCompareLabel(cmp).text, "+2 / −2");

    // 无交集（分叉超窗口）诚实返回 comparable: false
    const disjoint = compareBranchCommits([mkCommit("x1", ["x0"])], current);
    assert.equal(disjoint.comparable, false);
    assert.equal(formatBranchCompareLabel(disjoint).text, "");

    // 与当前一致
    const same = compareBranchCommits(current, current);
    assert.equal(same.comparable, true);
    assert.equal(same.aheadCount, 0);
    assert.equal(same.behindCount, 0);
    assert.equal(formatBranchCompareLabel(same).text, "与当前一致");

    // 纯落后当前
    const behindOnly = compareBranchCommits([mkCommit("base", ["old1"]), mkCommit("old1", [])], current);
    assert.equal(behindOnly.aheadCount, 0);
    assert.equal(behindOnly.behindCount, 2);
    assert.equal(formatBranchCompareLabel(behindOnly).text, "落后 2");
  });

  it("classifyCommitKind、summarizeCommitFiles、shouldAutoLoadMore 与 resolveViewingRowId 覆盖边界", () => {
    assert.equal(classifyCommitKind({ parents: ["p1", "p2"] }), "merge");
    assert.equal(classifyCommitKind({ parents: [] }), "initial");
    assert.equal(classifyCommitKind({ parents: ["p1"] }), "normal");

    const files: WorkspaceNumstat[] = [
      { path: "a.ts", added: 10, deleted: 3 },
      { path: "b.ts", origPath: "old.ts", added: 0, deleted: 0 },
      { path: "img.png", added: null, deleted: null },
    ];
    assert.deepEqual(summarizeCommitFiles(files), {
      fileCount: 3,
      totalAdded: 10,
      totalDeleted: 3,
      binaryCount: 1,
    });

    assert.equal(shouldAutoLoadMore({ scrollTop: 930, clientHeight: 200, scrollHeight: 1180, hasMore: true, loading: false, hasError: false }), true);
    assert.equal(shouldAutoLoadMore({ scrollTop: 100, clientHeight: 200, scrollHeight: 1180, hasMore: true, loading: false, hasError: false }), false);
    assert.equal(shouldAutoLoadMore({ scrollTop: 980, clientHeight: 200, scrollHeight: 1180, hasMore: true, loading: true, hasError: false }), false);
    assert.equal(shouldAutoLoadMore({ scrollTop: 980, clientHeight: 200, scrollHeight: 1180, hasMore: true, loading: false, hasError: true }), false);
    assert.equal(shouldAutoLoadMore({ scrollTop: 0, clientHeight: 300, scrollHeight: 200, hasMore: true, loading: false, hasError: false }), false);

    const refs: WorkspaceRef[] = [
      { name: "main", remote: false, oid: "1111111", current: true },
      { name: "origin/main", remote: true, oid: "1111111", current: false },
    ];
    assert.equal(
      resolveViewingRowId({ canUse110: false, target: { kind: "branch", ref: "origin/main", label: "origin/main", remote: true }, selectedStash: null, refs, worktrees: [], onHistoryTab: true }),
      null,
    );
    assert.equal(
      resolveViewingRowId({ canUse110: true, target: { kind: "branch", ref: "origin/main", label: "origin/main", remote: true }, selectedStash: null, refs, worktrees: [], onHistoryTab: true }),
      "remote:ref:origin/main",
    );
    assert.equal(
      resolveViewingRowId({ canUse110: true, target: null, selectedStash: null, refs, worktrees: [], onHistoryTab: true }),
      "local:ref:main",
    );
    assert.equal(
      resolveViewingRowId({ canUse110: true, target: null, selectedStash: null, refs, worktrees: [], onHistoryTab: false }),
      null,
    );
  });

  it("shouldAutoContinueSearch：搜索结果没铺满一屏、后面还有历史就自己接着翻，每个词有上限", () => {
    const base = { filtering: true, hasMore: true, loading: false, hasError: false, rows: 3, rowHeight: 26, viewHeight: 300, autoPages: 0 };
    assert.equal(shouldAutoContinueSearch(base), true);
    assert.equal(shouldAutoContinueSearch({ ...base, rows: 20 }), false, "已经铺满一屏：滚到底会自己加载");
    assert.equal(shouldAutoContinueSearch({ ...base, filtering: false }), false);
    assert.equal(shouldAutoContinueSearch({ ...base, hasMore: false }), false);
    assert.equal(shouldAutoContinueSearch({ ...base, loading: true }), false);
    assert.equal(shouldAutoContinueSearch({ ...base, hasError: true }), false);
    assert.equal(shouldAutoContinueSearch({ ...base, autoPages: SEARCH_AUTO_PAGES_MAX }), false, "到上限就停，让主人决定");
    assert.equal(shouldAutoContinueSearch({ ...base, viewHeight: 0 }), false, "列表还没排出来");
  });
});
