import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyGitStatus } from "./git-status.ts";
import {
  folderChildRows,
  folderRevealScrollTop,
  ancestorDirs,
  computeLineScrollTop,
  computeVisibleLines,
  findCommitByOid,
  followVisualMode,
  nearestExistingDir,
  OpenQueue,
  pauseFollowOnInteraction,
  pickGitDiffForPath,
  readFollowEnabled,
  shouldAcceptOpen,
  toggleFollowState,
  rowIndexForPath,
  LatestOnly,
  visibleRowsByOffset,
} from "./open-follow.ts";

describe("跟随状态机与打开队列", () => {
  it("默认开启跟随；手动交互自动暂停；再点按钮恢复而不改变持久化值", () => {
    assert.equal(readFollowEnabled(null), true);
    assert.equal(readFollowEnabled(false), false);

    const on = { enabled: true, paused: false };
    assert.equal(followVisualMode(on), "on");

    const paused = pauseFollowOnInteraction(on);
    assert.deepEqual(paused, { enabled: true, paused: true });
    assert.equal(followVisualMode(paused), "paused");

    // 暂停态点击按钮恢复，不改 persistEnabled
    const resumed = toggleFollowState(paused);
    assert.deepEqual(resumed.next, { enabled: true, paused: false });
    assert.equal(resumed.persistEnabled, null);

    // 正常开启态点击关闭并持久化
    const turnedOff = toggleFollowState(resumed.next);
    assert.deepEqual(turnedOff.next, { enabled: false, paused: false });
    assert.equal(turnedOff.persistEnabled, false);
    assert.equal(followVisualMode(turnedOff.next), "off");
    // 已关闭时手动交互不会变成 paused
    assert.deepEqual(pauseFollowOnInteraction(turnedOff.next), turnedOff.next);
  });

  it("user 与 agent 不受暂停或关闭影响；follow 仅在开启且未暂停时生效", () => {
    const fileTarget = { kind: "file" as const, project: "p1", path: "README.md" };
    assert.equal(shouldAcceptOpen({ target: fileTarget, source: "follow" }, { enabled: true, paused: false }), true);
    assert.equal(shouldAcceptOpen({ target: fileTarget, source: "follow" }, { enabled: true, paused: true }), false);
    assert.equal(shouldAcceptOpen({ target: fileTarget, source: "follow" }, { enabled: false, paused: false }), false);
    assert.equal(shouldAcceptOpen({ target: fileTarget, source: "user" }, { enabled: false, paused: false }), true);
    assert.equal(shouldAcceptOpen({ target: fileTarget, source: "agent" }, { enabled: true, paused: true }), true);
  });

  it("OpenQueue 连续入队只保留最后一个，取出后清空", () => {
    const q = new OpenQueue();
    q.enqueue({ target: { kind: "file", project: "p1", path: "a.ts" }, source: "user" });
    q.enqueue({ target: { kind: "file", project: "p1", path: "b.ts", line: 12 }, source: "agent" });
    assert.equal(q.peek()?.target.kind, "file");
    const item = q.take();
    assert.deepEqual(item?.target, { kind: "file", project: "p1", path: "b.ts", line: 12 });
    assert.equal(q.take(), null);
  });
});

describe("祖先目录回退、行定位与可见行区间", () => {
  it("missing 文件回退到最近存在的祖先目录", () => {
    assert.deepEqual(ancestorDirs("a/b/c/missing.ts"), ["", "a", "a/b", "a/b/c"]);
    const existing = new Set(["", "a"]);
    assert.equal(nearestExistingDir("a/b/c/missing.ts", existing), "a");
    assert.equal(nearestExistingDir("x/y.ts", existing), "");
  });

  it("computeLineScrollTop 将目标行定位到居中偏上（约 35% 视口高度）", () => {
    // 第 50 行，行高 20 → lineTop = 980；视口 400 → 偏移 140 → scrollTop = 840
    assert.equal(computeLineScrollTop(50, 200, 20, 400), 840);
    // 顶部行不产生负值
    assert.equal(computeLineScrollTop(2, 200, 20, 400), 0);
    // 超出行数夹紧到末行
    assert.equal(computeLineScrollTop(999, 100, 20, 400), 1840);
  });

  it("computeVisibleLines 计算 1-based 可见闭区间", () => {
    assert.deepEqual(computeVisibleLines(0, 400, 20, 100), [1, 20]);
    assert.deepEqual(computeVisibleLines(200, 400, 20, 100), [11, 30]);
    assert.deepEqual(computeVisibleLines(1900, 400, 20, 100), [96, 100]);
    assert.equal(computeVisibleLines(0, 400, 20, 0), undefined);
  });
});

describe("Git 目标解析（gitDiff 优先级与 commit 前缀匹配）", () => {
  it("pickGitDiffForPath 未暂存优先，没有才取暂存区，无改动返回 null", () => {
    const status = classifyGitStatus({
      branch: { head: "main" },
      files: [
        { path: "both.ts", x: "M", y: "M", kind: "changed" },
        { path: "staged-only.ts", x: "A", y: ".", kind: "changed" },
        { path: "new.ts", x: "?", y: "?", kind: "untracked" },
      ],
    });
    assert.deepEqual(pickGitDiffForPath(status, "both.ts"), { path: "both.ts", section: "unstaged" });
    assert.deepEqual(pickGitDiffForPath(status, "staged-only.ts"), { path: "staged-only.ts", section: "staged" });
    assert.deepEqual(pickGitDiffForPath(status, "new.ts"), { path: "new.ts", section: "untracked" });
    assert.equal(pickGitDiffForPath(status, "clean.ts"), null);
  });

  it("findCommitByOid 支持短哈希前缀与大小写不敏感匹配", () => {
    const commits = [
      { oid: "a8f2c1d999", parents: [], author: "a", email: "a@b", time: 1, subject: "s1" },
      { oid: "7c31e09abc", parents: [], author: "b", email: "b@b", time: 2, subject: "s2" },
    ];
    assert.equal(findCommitByOid(commits, "A8F2C1D")?.subject, "s1");
    assert.equal(findCommitByOid(commits, "7c31e09abc")?.subject, "s2");
    assert.equal(findCommitByOid(commits, "deadbeef"), undefined);
  });
});

describe("在文件树里打开文件夹：滚到哪", () => {
  const base = { rowHeight: 24, viewHeight: 240, totalRows: 100 };
  it("文件夹在视野最底下：挪到顶上，上面留两行，下面露出它里面的东西", () => {
    assert.deepEqual(folderRevealScrollTop({ ...base, index: 9, childRows: 1, scrollTop: 0 }), { scrollTop: 7 * 24, tailPad: 0 });
  });
  it("已经在视野上部、整块看得见：不动", () => {
    assert.deepEqual(folderRevealScrollTop({ ...base, index: 2, childRows: 3, scrollTop: 0 }), { scrollTop: 0, tailPad: 0 });
  });
  it("在上面看不见：同样挪到顶上留两行；靠近开头时不滚成负的", () => {
    assert.deepEqual(folderRevealScrollTop({ ...base, index: 20, childRows: 2, scrollTop: 40 * 24 }), { scrollTop: 18 * 24, tailPad: 0 });
    assert.deepEqual(folderRevealScrollTop({ ...base, index: 1, childRows: 50, scrollTop: 30 * 24 }), { scrollTop: 0, tailPad: 0 });
  });
  it("快到末尾滚不上去：末尾垫一段空白，照样摆到顶上", () => {
    assert.deepEqual(folderRevealScrollTop({ ...base, index: 98, childRows: 1, scrollTop: 0 }), { scrollTop: 96 * 24, tailPad: 96 * 24 + 240 - 100 * 24 });
  });
  it("展开出来的行：紧跟其后、路径在它下面的才算", () => {
    const rows = [{ path: "a" }, { path: "a/x" }, { path: "a/y" }, { path: "ab" }, { path: "a/z" }];
    assert.equal(folderChildRows(rows, 0), 2);
    assert.equal(folderChildRows(rows, 3), 0);
  });
});

describe("rowIndexForPath", () => {
  it("合成一行的单孩子链，中间层也落在这一行", () => {
    const rows = [{ path: "a.ts" }, { path: "deep/a/b", compactPaths: ["deep", "deep/a", "deep/a/b"] }, { path: "z" }];
    assert.equal(rowIndexForPath(rows, "deep/a"), 1);
    assert.equal(rowIndexForPath(rows, "deep/a/b"), 1);
    assert.equal(rowIndexForPath(rows, "z"), 2);
    assert.equal(rowIndexForPath(rows, "nope"), -1);
  });
});

describe("预览里的异步结果与换行模式的可见行", () => {
  it("LatestOnly：后面又开始画别的，前一次晚到的结果就不算数", () => {
    const latest = new LatestOnly();
    const diff = latest.begin();
    assert.equal(diff(), true);
    const content = latest.begin();
    assert.equal(diff(), false, "切回内容之后，晚到的改动不能再画");
    assert.equal(content(), true);
  });

  it("visibleRowsByOffset：行高不一样时按每行真实的上下边算，不按固定行高估", () => {
    // 5 行：高度 20、60、20、100、20（换行后一行占好几行高）
    const heights = [20, 60, 20, 100, 20];
    const tops = heights.map((_, i) => heights.slice(0, i).reduce((a, b) => a + b, 0));
    const edge = (i: number) => ({ top: tops[i]!, bottom: tops[i]! + heights[i]! });
    assert.deepEqual(visibleRowsByOffset(5, edge, 0, 50), [1, 2]);
    assert.deepEqual(visibleRowsByOffset(5, edge, 80, 20), [3, 3]);
    assert.deepEqual(visibleRowsByOffset(5, edge, 90, 100), [3, 4]);
    assert.deepEqual(visibleRowsByOffset(5, edge, 150, 1000), [4, 5]);
    // 按固定 20px 估的话，滚到 150 会报成第 8 行往后——根本没有那么多行
    assert.deepEqual(visibleRowsByOffset(5, edge, 5000, 100), [5, 5]);
    assert.equal(visibleRowsByOffset(0, edge, 0, 100), undefined);
  });
});
