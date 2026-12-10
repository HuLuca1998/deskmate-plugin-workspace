import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_PERSISTED_SESSIONS,
  parseActiveFileMessage,
  parseGitSessionState,
  parsePreviewSessionState,
  parseRevealDirMessage,
  parseSessionGitStatus,
  parseTreeSessionState,
  pushRecentFile,
  readLruEntry,
  writeLruEntry,
} from "./session-state.ts";

describe("session-state 持久化 LRU 与跨视图消息校验", () => {
  it("LRU 写入最多保留 50 个对话，按 updatedAt 淘汰最旧项", () => {
    let bucket: unknown = null;
    for (let i = 1; i <= 55; i++) {
      bucket = writeLruEntry(
        bucket,
        `sess-${i}`,
        { expanded: [`dir-${i}`], scrollTop: i * 10 },
        parseTreeSessionState,
        i * 1000,
      );
    }
    const keys = Object.keys(bucket as Record<string, unknown>);
    assert.equal(keys.length, MAX_PERSISTED_SESSIONS);
    assert.equal(readLruEntry(bucket, "sess-1", parseTreeSessionState), undefined);
    assert.equal(readLruEntry(bucket, "sess-5", parseTreeSessionState), undefined);
    assert.deepEqual(readLruEntry(bucket, "sess-6", parseTreeSessionState), { expanded: ["dir-6"], scrollTop: 60 });
    assert.deepEqual(readLruEntry(bucket, "sess-55", parseTreeSessionState), { expanded: ["dir-55"], scrollTop: 550 });
  });

  it("非法存盘数据按 unknown 安全回落默认值", () => {
    assert.deepEqual(parsePreviewSessionState(null), { tab: "content", mdMode: "rendered", scrollTop: 0, recentFiles: [] });
    assert.deepEqual(parsePreviewSessionState({ tab: "diff", mdMode: "source", scrollTop: -10, recentFiles: ["a.ts", 123, ""] }), {
      tab: "diff", mdMode: "source", scrollTop: 0, recentFiles: ["a.ts"],
    });
    assert.deepEqual(parseGitSessionState({ tab: "history", narrowTab: "refs", changesScrollTop: 88.6 }), {
      tab: "history", narrowTab: "refs", changesScrollTop: 89, historyScrollTop: 0, refsScrollTop: 0,
    });
    assert.deepEqual(
      parseGitSessionState({ tab: "history", viewingRef: "origin/main", viewingKind: "branch", viewingRemote: true }),
      {
        tab: "history", narrowTab: "changes", viewingRef: "origin/main", viewingKind: "branch", viewingRemote: true,
        changesScrollTop: 0, historyScrollTop: 0, refsScrollTop: 0,
      },
    );
    // 非法 commitOid 不应进入 commit-file 模式
    assert.deepEqual(parsePreviewSessionState({ filePath: "a.ts", tab: "commit-file", commitOid: "BAD!" }), {
      filePath: "a.ts", tab: "content", mdMode: "rendered", scrollTop: 0, recentFiles: [],
    });
    assert.deepEqual(parsePreviewSessionState({ filePath: "a.ts", tab: "commit-file", commitOid: "a1b2c3d" }), {
      filePath: "a.ts", tab: "commit-file", commitOid: "a1b2c3d", mdMode: "rendered", scrollTop: 0, recentFiles: [],
    });
  });

  it("pushRecentFile 去重、置顶并限制上限 8 条", () => {
    let list: string[] = [];
    for (let i = 1; i <= 10; i++) list = pushRecentFile(list, `src/f${i}.ts`);
    assert.equal(list.length, 8);
    assert.equal(list[0], "src/f10.ts");
    list = pushRecentFile(list, "/src/f5.ts/");
    assert.equal(list[0], "src/f5.ts");
    assert.equal(list.filter((x) => x === "src/f5.ts").length, 1);
  });

  it("跨视图广播严格过滤非本对话的 session，防止多对话串线", () => {
    assert.equal(parseActiveFileMessage({ session: "other", project: "p1", path: "a.ts" }, "mine"), null);
    assert.deepEqual(parseActiveFileMessage({ session: "mine", project: "p1", path: "/src/a.ts", source: "follow" }, "mine"), {
      session: "mine", project: "p1", path: "src/a.ts", source: "follow",
    });

    assert.equal(parseRevealDirMessage({ session: "other", project: "p1", path: "src" }, "mine"), null);
    assert.deepEqual(parseRevealDirMessage({ session: "mine", project: "p1", path: "/src/ui/" }, "mine"), {
      session: "mine", project: "p1", path: "src/ui",
    });

    const validStatus = { branch: { head: "main" }, files: [] };
    assert.equal(parseSessionGitStatus({ session: "other", project: "p1", status: validStatus }, "mine", "p1"), null);
    assert.equal(parseSessionGitStatus({ session: "mine", project: "p2", status: validStatus }, "mine", "p1"), null);
    assert.ok(parseSessionGitStatus({ session: "mine", project: "p1", status: validStatus }, "mine", "p1"));
  });
});
