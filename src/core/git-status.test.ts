import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyGitStatus, gitBadgeLabel, parseGitStatusMessage, summarizeBranch } from "./git-status.ts";

describe("classifyGitStatus 状态归类与脏目录计算", () => {
  it("正确拆分冲突、暂存、未暂存、未跟踪，且同时修改暂存与工作区的文件会进入两边", () => {
    const res = classifyGitStatus(
      {
        branch: { head: "feat/workspace", upstream: "origin/feat/workspace", ahead: 2, behind: 1 },
        files: [
          { path: "src/a.ts", x: "M", y: "M", kind: "changed" },
          { path: "src/b.ts", x: "A", y: ".", kind: "changed" },
          { path: "src/old.ts", x: ".", y: "D", kind: "changed" },
          { path: "src/new-name.ts", origPath: "src/prev.ts", x: "R", y: ".", kind: "renamed" },
          { path: "src/conflict.ts", x: "U", y: "U", kind: "unmerged" },
          { path: "notes/todo.md", x: "?", y: "?", kind: "untracked" },
          { path: "dist/out.js", x: "!", y: "!", kind: "ignored" },
        ],
      },
      {
        stagedNumstat: [
          { path: "src/a.ts", added: 10, deleted: 2 },
          { path: "src/b.ts", added: 50, deleted: 0 },
        ],
        unstagedNumstat: [{ path: "src/a.ts", added: 3, deleted: 1 }],
      },
    );

    assert.deepEqual(
      res.staged.map((x) => [x.path, x.badge, x.tone, x.added, x.deleted]),
      [
        ["src/a.ts", "M", "warn", 10, 2],
        ["src/b.ts", "A", "ok", 50, 0],
        ["src/new-name.ts", "R", "warn", null, null],
      ],
    );
    assert.deepEqual(
      res.unstaged.map((x) => [x.path, x.badge, x.tone, x.added, x.deleted]),
      [
        ["src/a.ts", "M", "warn", 3, 1],
        ["src/old.ts", "D", "danger", null, null],
      ],
    );
    assert.deepEqual(
      res.unmerged.map((x) => [x.path, x.badge, x.tone]),
      [["src/conflict.ts", "U", "danger"]],
    );
    assert.deepEqual(
      res.untracked.map((x) => [x.path, x.badge, x.tone]),
      [["notes/todo.md", "?", "ok"]],
    );
    assert.equal(res.ignoredPaths.has("dist/out.js"), true);
    // 两页状态字母统一：未跟踪 ?、冲突 U、忽略无字母
    assert.equal(res.fileDecorations.get("notes/todo.md")?.badge, "?");
    assert.equal(res.fileDecorations.get("src/conflict.ts")?.badge, "U");
    assert.equal(res.fileDecorations.get("dist/out.js")?.badge, "");
    // 去重后共有 6 个改动路径（dist/out.js 被忽略不计）
    assert.equal(res.totalChanges, 6);
    // 目录脏点按最高严重度聚合：src 含 danger（冲突/删除），notes 只有 untracked (ok)
    assert.equal(res.dirtyDirs.get("src"), "danger");
    assert.equal(res.dirtyDirs.get("notes"), "ok");
    assert.equal(res.dirtyDirs.has("dist"), false);
    assert.equal(res.dirtyDirCounts.get("src"), 5);
    assert.equal(res.dirtyDirCounts.get("notes"), 1);
    assert.equal(res.dirtyDirCounts.has("dist"), false);
  });

  it("summarizeBranch 正确处理正常分支与游离 HEAD", () => {
    const normal = summarizeBranch({
      branch: { head: "main", oid: "abcdef1234567890", upstream: "origin/main", ahead: 3, behind: 2 },
      files: [],
    });
    assert.deepEqual(normal, {
      label: "main",
      detached: false,
      oid: "abcdef1",
      upstream: "origin/main",
      ahead: 3,
      behind: 2,
    });

    const detached = summarizeBranch({
      branch: { oid: "1234567890abcdef" },
      files: [],
    });
    assert.equal(detached.detached, true);
    assert.equal(detached.label, "游离 1234567");
    assert.equal(detached.ahead, 0);
    assert.equal(detached.behind, 0);
  });

  it("parseGitStatusMessage 逐项校验跨页广播消息并拒绝非法载荷", () => {
    assert.equal(parseGitStatusMessage(null), null);
    assert.equal(parseGitStatusMessage({ project: "", status: { branch: {}, files: [] } }), null);
    assert.equal(parseGitStatusMessage({ project: "p1", status: { branch: {} } }), null);
    const ok = parseGitStatusMessage({ project: "p1", status: { branch: { head: "main" }, files: [] } });
    assert.equal(ok?.project, "p1");
    assert.equal(ok?.status.branch.head, "main");
  });

  it("gitBadgeLabel 给状态字母一个中文说法", () => {
    assert.deepEqual(["M", "A", "D", "R", "?", "U", "X"].map(gitBadgeLabel), ["已修改", "已添加", "已删除", "已改名", "未跟踪", "有冲突", "有改动"]);
  });
});
