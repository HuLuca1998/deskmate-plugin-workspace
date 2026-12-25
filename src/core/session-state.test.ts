import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GIT_REF_EXPANDED_KEY,
  GIT_VIEW_STATE_KEY,
  MAX_PERSISTED_SESSIONS,
  PREVIEW_VIEW_STATE_KEY,
  TREE_VIEW_STATE_KEY,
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

it("广播来的 git 状态逐项看：坏的文件条目丢掉，分支字段按类型取（旧版页面发来的也不会让归类抛错）", () => {
  const status = {
    branch: { head: "main", oid: 42, ahead: "3", behind: 1, upstream: "" },
    files: [
      { path: "a.ts", x: "M", y: ".", kind: "changed" },
      { x: "M", y: ".", kind: "changed" },
      { path: "b.ts", x: "M", y: ".", kind: "weird" },
      null,
      "junk",
      { path: "new.ts", origPath: "old.ts", x: "R", y: ".", kind: "renamed" },
      { path: "c.ts", origPath: 7, x: "?", y: "?", kind: "untracked" },
    ],
  };
  const parsed = parseSessionGitStatus({ session: "mine", project: "p1", status }, "mine", "p1");
  assert.deepEqual(parsed?.status, {
    branch: { head: "main", behind: 1 },
    files: [
      { path: "a.ts", x: "M", y: ".", kind: "changed" },
      { path: "new.ts", origPath: "old.ts", x: "R", y: ".", kind: "renamed" },
    ],
  });
  // 全都合格时原样用，不白拷一份
  const good = { branch: { head: "main" }, files: [{ path: "a.ts", x: "M", y: ".", kind: "changed" }] };
  assert.equal(parseSessionGitStatus({ session: "mine", project: "p1", status: good }, "mine", "p1")?.status.files, good.files);
});

it("存盘的展开目录：太长的路径不存；名叫 __proto__ 的桶不收", () => {
  const long = "d/".repeat(600);
  assert.deepEqual(parseTreeSessionState({ expanded: ["src", long, "docs"] }).expanded, ["src", "docs"]);
  const raw = JSON.parse('{"__proto__": {"updatedAt": 1, "data": {}}, "s1": {"updatedAt": 2, "data": {"expanded": []}}}') as unknown;
  const next = writeLruEntry(raw, "s2", parseTreeSessionState({}), parseTreeSessionState, 3);
  assert.deepEqual(Object.keys(next).sort(), ["s1", "s2"]);
  assert.equal(Object.getPrototypeOf(next), Object.prototype, "不能把存盘里的东西接到原型上");
});

it("存盘的键都合宿主 data 的规矩（不许冒号，宿主 server/src/modules/plugins/state.ts）", () => {
  const HOST_DATA_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
  for (const k of [TREE_VIEW_STATE_KEY, PREVIEW_VIEW_STATE_KEY, GIT_VIEW_STATE_KEY, GIT_REF_EXPANDED_KEY])
    assert.ok(HOST_DATA_KEY.test(k), k);
});
