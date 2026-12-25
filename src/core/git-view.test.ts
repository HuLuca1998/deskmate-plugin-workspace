import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceInvalidation } from "../sdk/deskmate.ts";
import { classifyGitStatus } from "./git-status.ts";
import {
  describeUpstream,
  formatWorktreeSummary,
  GitRefreshCoalescer,
  hasMoreCommitPages,
  partitionRefs,
  planGitInvalidation,
  resolveSelectedDiffTarget,
  sectionLabel,
  shouldStartWatch,
  type GitRefreshFlags,
} from "./git-view.ts";

function makeNotice(overrides: Partial<WorkspaceInvalidation> = {}): WorkspaceInvalidation {
  return {
    project: "p1",
    epoch: 1,
    seq: 1,
    invalidatedDirs: [],
    invalidatedFiles: [],
    dirsOnly: false,
    git: { worktree: false, shared: false },
    resyncRequired: false,
    ...overrides,
  };
}

describe("git-view 纯逻辑", () => {
  it("planGitInvalidation 按 resyncRequired、git.worktree/shared 与当前文件路径细粒度规划刷新", () => {
    assert.deepEqual(
      planGitInvalidation(makeNotice({ git: { worktree: true, shared: false } }), "src/a.ts"),
      { reloadWorktree: true, reloadShared: false, reloadSelectedDiff: true },
    );
    assert.deepEqual(
      planGitInvalidation(makeNotice({ git: { worktree: false, shared: true } }), null),
      { reloadWorktree: false, reloadShared: true, reloadSelectedDiff: false },
    );
    assert.deepEqual(
      planGitInvalidation(makeNotice({ resyncRequired: true }), "src/a.ts"),
      { reloadWorktree: true, reloadShared: true, reloadSelectedDiff: true },
    );
    assert.deepEqual(
      planGitInvalidation(makeNotice({ invalidatedFiles: ["/src/a.ts"] }), "src/a.ts"),
      { reloadWorktree: false, reloadShared: false, reloadSelectedDiff: true },
    );
    assert.deepEqual(
      planGitInvalidation(makeNotice({ invalidatedFiles: ["src/other.ts"] }), "src/a.ts"),
      { reloadWorktree: false, reloadShared: false, reloadSelectedDiff: false },
    );
    assert.deepEqual(
      planGitInvalidation(makeNotice({ dirsOnly: true }), "src/a.ts"),
      { reloadWorktree: false, reloadShared: false, reloadSelectedDiff: true },
    );
    assert.deepEqual(
      planGitInvalidation(makeNotice({ dirsOnly: true }), null),
      { reloadWorktree: false, reloadShared: false, reloadSelectedDiff: false },
    );
  });

  it("GitRefreshCoalescer 合并尾随标记并保证单飞，运行中到达的新标记自动续跑一轮", async () => {
    const runs: GitRefreshFlags[] = [];
    let releaseFirst!: () => void;
    let firstStarted = false;
    const coalescer = new GitRefreshCoalescer(
      async (flags) => {
        runs.push({ ...flags });
        if (!firstStarted) {
          firstStarted = true;
          await new Promise<void>((r) => { releaseFirst = r; });
        }
      },
      { debounceMs: 15, maxWaitMs: 60 },
    );
    coalescer.schedule({ worktree: true });
    coalescer.schedule({ diff: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0], { worktree: true, shared: false, diff: true });

    // 第一轮尚在执行时到达 shared，不能并发，应在结束后单飞补跑
    coalescer.schedule({ shared: true });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(runs.length, 1);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(runs.length, 2);
    assert.deepEqual(runs[1], { worktree: false, shared: true, diff: false });
  });

  it("GitRefreshCoalescer：刷新抛错不变成没人接的拒绝，那一批并回去等下一次一起重试", async () => {
    const runs: GitRefreshFlags[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let fail = true;
      const coalescer = new GitRefreshCoalescer(
        async (flags) => {
          runs.push({ ...flags });
          if (fail) { fail = false; throw new Error("boom"); }
        },
        { debounceMs: 5, maxWaitMs: 20 },
      );
      coalescer.schedule({ worktree: true });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(runs.length, 1, "失败之后不自己空转重试");
      coalescer.schedule({ shared: true });
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(runs[1], { worktree: true, shared: true, diff: false });
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("resolveSelectedDiffTarget 优先保持同路径同分组的旧选中项，否则回退首项", () => {
    const classified = classifyGitStatus({
      branch: { head: "main" },
      files: [
        { path: "src/a.ts", x: "M", y: "M", kind: "changed" },
        { path: "src/b.ts", origPath: "src/old.ts", x: "R", y: ".", kind: "renamed" },
        { path: "new.md", x: "?", y: "?", kind: "untracked" },
      ],
    });

    // 同路径但在 unstaged，必须精确保持 unstaged 分组
    assert.deepEqual(
      resolveSelectedDiffTarget(classified, { path: "src/a.ts", section: "unstaged" }),
      { path: "src/a.ts", section: "unstaged" },
    );

    // 选中已重命名项时保留 origPath
    assert.deepEqual(
      resolveSelectedDiffTarget(classified, { path: "src/b.ts", section: "staged" }),
      { path: "src/b.ts", section: "staged", origPath: "src/old.ts" },
    );

    // 旧选中项已消失，回退到全部改动第一项（staged 的 src/a.ts）
    assert.deepEqual(
      resolveSelectedDiffTarget(classified, { path: "gone.ts", section: "unstaged" }),
      { path: "src/a.ts", section: "staged" },
    );

    // 工作区干净时返回 null
    assert.equal(resolveSelectedDiffTarget(classifyGitStatus(null), null), null);
  });

  it("sectionLabel、partitionRefs、formatWorktreeSummary 与 hasMoreCommitPages 返回准确结果", () => {
    assert.equal(sectionLabel("staged"), "暂存区");
    assert.equal(sectionLabel("unstaged"), "工作区");
    assert.equal(sectionLabel("untracked"), "未跟踪");
    assert.equal(sectionLabel("unmerged"), "冲突");

    const part = partitionRefs([
      { name: "main", remote: false, oid: "111", current: true },
      { name: "origin/main", remote: true, oid: "111", current: false },
      { name: "feat/x", remote: false, oid: "222", current: false },
    ]);
    assert.deepEqual(part.local.map((r) => r.name), ["main", "feat/x"]);
    assert.deepEqual(part.remote.map((r) => r.name), ["origin/main"]);

    assert.deepEqual(
      formatWorktreeSummary({
        name: "repo", current: true,
        branch: "main",
        detached: false,
        bare: false,
        locked: true,
        prunable: false,
      }),
      { title: "main", flags: ["锁定"] },
    );
    assert.deepEqual(
      formatWorktreeSummary({
        name: "wt", current: false,
        head: "abcdef123456",
        detached: true,
        bare: false,
        locked: false,
        prunable: true,
      }),
      { title: "游离 abcdef1", flags: ["可清理"] },
    );
    assert.deepEqual(
      formatWorktreeSummary({
        name: "bare", current: false,
        detached: false,
        bare: true,
        locked: false,
        prunable: false,
      }),
      { title: "bare", flags: ["bare"] },
    );

    assert.equal(hasMoreCommitPages(false, 30, 30), true);
    assert.equal(hasMoreCommitPages(false, 29, 30), false);
    assert.equal(hasMoreCommitPages(true, 30, 30), false);
  });

  it("shouldStartWatch 同一项目已订阅时不重复订阅，防止 resync 死循环", () => {
    assert.equal(shouldStartWatch(null, "p1", true), true);
    assert.equal(shouldStartWatch("p1", "p1", true), false);
    assert.equal(shouldStartWatch("p1", "p2", true), true);
    assert.equal(shouldStartWatch(null, "p1", false), false);
    assert.equal(shouldStartWatch("p1", "p2", false), false);
  });

  it("describeUpstream 准确识别分叉与同步状态", () => {
    const div = describeUpstream({ upstream: "origin/main", ahead: 2, behind: 3 });
    assert.equal(div.remoteName, "origin");
    assert.equal(div.diverged, true);
    assert.match(div.hint, /分叉/);

    const synced = describeUpstream({ upstream: "origin/main", ahead: 0, behind: 0 });
    assert.equal(synced.diverged, false);
    assert.match(synced.hint, /已与上游/);

    const none = describeUpstream({ ahead: 0, behind: 0 });
    assert.equal(none.remoteName, "无上游");
  });
});
