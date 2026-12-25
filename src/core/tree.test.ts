import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyGitStatus } from "./git-status.ts";
import {
  buildPathTrie,
  compactTrieChain,
  computeTreeKeyAction,
  computeVirtualWindow,
  FileTreeStore,
  isPathIgnoredByRules,
  computeTreeKeyActionAt, nearestScrollTop, pickTabStop,
  parseGitIgnore, rowToRefocus } from "./tree.ts";

describe("FileTreeStore 懒展开与扁平化", () => {
  it("目录首次展开才要求加载，折叠和二次展开直接复用缓存", () => {
    const store = new FileTreeStore();
    store.setListing("", {
      truncated: false,
      entries: [
        { name: "src", kind: "dir" },
        { name: "README.md", kind: "file", size: 128 },
      ],
    });

    const first = store.toggleDir("src");
    assert.deepEqual(first, { expanded: true, needsLoad: true });

    store.setListing("src", {
      truncated: false,
      entries: [{ name: "main.ts", kind: "file", size: 256 }],
    });

    const collapse = store.toggleDir("src");
    assert.deepEqual(collapse, { expanded: false, needsLoad: false });

    const reopen = store.toggleDir("src");
    assert.deepEqual(reopen, { expanded: true, needsLoad: false });

    const rows = store.flatten({ showIgnored: false, showHidden: true });
    assert.deepEqual(
      rows.map((r) => [r.path, r.depth, r.expanded]),
      [
        ["src", 0, true],
        ["src/main.ts", 1, false],
        ["README.md", 0, false],
      ],
    );
  });

  it("折叠目录包含改动时显示脏点，展开后取消目录脏点并着色子文件", () => {
    const classified = classifyGitStatus({
      branch: { head: "main" },
      files: [
        { path: "src/ui/app.ts", x: ".", y: "M", kind: "changed" },
        { path: "src/core/new.ts", x: "?", y: "?", kind: "untracked" },
      ],
    });
    const store = new FileTreeStore();
    store.setListing("", {
      truncated: false,
      entries: [{ name: "src", kind: "dir" }],
    });
    store.setListing("src", {
      truncated: false,
      entries: [
        { name: "core", kind: "dir" },
        { name: "ui", kind: "dir" },
      ],
    });

    // src 折叠时应透出 warn（warn 优先级高于 ok）
    let rows = store.flatten({
      fileDecorations: classified.fileDecorations,
      dirtyDirs: classified.dirtyDirs,
      showIgnored: false,
      showHidden: true,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.dirtyDot, "warn");

    // 展开 src 后，src 自身不再显示折叠脏点，子目录各自带精确语义色脏点
    store.toggleDir("src");
    rows = store.flatten({
      fileDecorations: classified.fileDecorations,
      dirtyDirs: classified.dirtyDirs,
      showIgnored: false,
      showHidden: true,
    });
    assert.equal(rows.find((r) => r.path === "src")?.dirtyDot, undefined);
    assert.equal(rows.find((r) => r.path === "src/core")?.dirtyDot, "ok");
    assert.equal(rows.find((r) => r.path === "src/ui")?.dirtyDot, "warn");
  });

  it("按 showIgnored 和 .gitignore 规则过滤忽略文件，且始终隐藏 .git 目录", () => {
    const rules = parseGitIgnore("node_modules/\n*.log\n!important.log\n");
    assert.equal(isPathIgnoredByRules("node_modules", true, rules), true);
    assert.equal(isPathIgnoredByRules("debug.log", false, rules), true);
    assert.equal(isPathIgnoredByRules("important.log", false, rules), false);

    const store = new FileTreeStore();
    store.setListing("", {
      truncated: false,
      entries: [
        { name: ".git", kind: "dir" },
        { name: "node_modules", kind: "dir" },
        { name: "debug.log", kind: "file", size: 10 },
        { name: "important.log", kind: "file", size: 20 },
        { name: "index.ts", kind: "file", size: 30 },
      ],
    });

    const hiddenIgnored = store.flatten({
      ignoreRules: rules,
      showIgnored: false,
      showHidden: true,
    });
    assert.deepEqual(
      hiddenIgnored.map((r) => r.path),
      ["important.log", "index.ts"],
    );

    const shownIgnored = store.flatten({
      ignoreRules: rules,
      showIgnored: true,
      showHidden: true,
    });
    assert.deepEqual(
      shownIgnored.map((r) => [r.path, r.ignored]),
      [
        ["node_modules", true],
        ["debug.log", true],
        ["important.log", false],
        ["index.ts", false],
      ],
    );
  });

  it("expandAncestors 只返回尚未缓存的祖先目录", () => {
    const store = new FileTreeStore();
    store.setListing("", { truncated: false, entries: [{ name: "a", kind: "dir" }] });
    const missing = store.expandAncestors("a/b/c.ts");
    assert.deepEqual(missing, ["a", "a/b"]);
    assert.equal(store.expanded.has("a"), true);
    assert.equal(store.expanded.has("a/b"), true);
  });

  it("toggleDirInRows 局部插删行并保留未变行的对象引用，且忽略规则在 setListing 时缓存", () => {
    const store = new FileTreeStore();
    const rules = parseGitIgnore("*.tmp\n");
    store.setIgnoreRules(rules);
    store.setListing("", {
      truncated: false,
      entries: [
        { name: "src", kind: "dir" },
        { name: "README.md", kind: "file" },
      ],
    });
    store.setListing("src", {
      truncated: false,
      entries: [
        { name: "a.ts", kind: "file" },
        { name: "skip.tmp", kind: "file" },
      ],
    });
    const opts = { showIgnored: false, showHidden: true };
    const initial = store.flatten(opts);
    assert.deepEqual(initial.map((r) => r.path), ["src", "README.md"]);
    const readmeRef = initial[1];

    const expanded = store.toggleDirInRows(initial, "src", opts);
    assert.equal(expanded.expanded, true);
    assert.equal(expanded.needsLoad, false);
    assert.deepEqual(expanded.rows.map((r) => r.path), ["src", "src/a.ts", "README.md"]);
    assert.equal(expanded.rows[2], readmeRef);

    const collapsed = store.toggleDirInRows(expanded.rows, "src", opts);
    assert.equal(collapsed.expanded, false);
    assert.deepEqual(collapsed.rows.map((r) => r.path), ["src", "README.md"]);
    assert.equal(collapsed.rows[1], readmeRef);
  });

  it("紧凑目录链将单子目录连成 src/plugins，并给折叠目录带改动计数", () => {
    const store = new FileTreeStore();
    store.setListing("", { truncated: false, entries: [{ name: "src", kind: "dir" }] });
    store.setListing("src", { truncated: false, entries: [{ name: "plugins", kind: "dir" }] });
    store.setListing("src/plugins", { truncated: false, entries: [{ name: "api.ts", kind: "file" }] });
    store.toggleDir("src");
    store.toggleDir("src/plugins");

    const dirtyDirs = new Map<string, "warn">([["src", "warn"], ["src/plugins", "warn"]]);
    const dirtyDirCounts = new Map<string, number>([["src", 2], ["src/plugins", 2]]);
    const rows = store.flatten({ dirtyDirs, dirtyDirCounts, showIgnored: false, showHidden: true });
    assert.deepEqual(rows.map((r) => [r.path, r.name, r.depth]), [
      ["src/plugins", "src/plugins", 0],
      ["src/plugins/api.ts", "api.ts", 1],
    ]);

    const collapsed = store.toggleDirInRows(rows, "src/plugins", { dirtyDirs, dirtyDirCounts, showIgnored: false, showHidden: true });
    assert.equal(collapsed.expanded, false);
    assert.equal(collapsed.rows.length, 1);
    assert.equal(collapsed.rows[0]?.path, "src");
    assert.equal(collapsed.rows[0]?.dirtyCount, 2);
  });
});

describe("FileTreeStore 缓存失效规划", () => {
  it("局部失效只重取已展开目录和当前打开文件，未展开目录直接清缓存不发请求", () => {
    const store = new FileTreeStore();
    store.setListing("", { truncated: false, entries: [] });
    store.toggleDir("src");
    store.setListing("src", { truncated: false, entries: [] });
    // docs 曾经加载过但已折叠
    store.setListing("docs", { truncated: false, entries: [] });

    const plan = store.planInvalidation(
      {
        project: "p1",
        epoch: 1,
        seq: 2,
        invalidatedDirs: ["docs"],
        invalidatedFiles: ["src/app.ts"],
        dirsOnly: false,
        git: { worktree: true, shared: false },
        resyncRequired: false,
      },
      "src/app.ts",
    );

    assert.deepEqual(plan.reloadDirs, ["src"]);
    assert.equal(plan.reloadOpenFile, true);
    assert.equal(plan.reloadGit, true);
    // 未展开的 docs 缓存应被作废，确保下次展开重新拉取
    assert.equal(store.hasListing("docs"), false);
  });

  it("dirsOnly 批量失效且当前文件所在目录受影响时触发重读当前文件", () => {
    const store = new FileTreeStore();
    store.setListing("", { truncated: false, entries: [] });
    store.toggleDir("src");
    store.setListing("src", { truncated: false, entries: [] });

    const plan = store.planInvalidation(
      {
        project: "p1",
        epoch: 1,
        seq: 3,
        invalidatedDirs: ["src"],
        invalidatedFiles: [],
        dirsOnly: true,
        git: { worktree: false, shared: false },
        resyncRequired: false,
      },
      "src/main.ts",
    );

    assert.deepEqual(plan.reloadDirs, ["src"]);
    assert.equal(plan.reloadOpenFile, true);
    assert.equal(plan.reloadGit, false);
  });

  it("resyncRequired 保留已展开目录缓存防止闪空，清掉未展开目录缓存，并要求重取已展开目录、当前文件与 Git", () => {
    const store = new FileTreeStore();
    store.setListing("", { truncated: false, entries: [] });
    store.toggleDir("src");
    store.toggleDir("src/ui");
    store.setListing("src", { truncated: false, entries: [] });
    store.setListing("src/ui", { truncated: false, entries: [] });
    store.setListing("docs", { truncated: false, entries: [] });

    const plan = store.planInvalidation(
      {
        project: "p1",
        epoch: 2,
        seq: 0,
        invalidatedDirs: [],
        invalidatedFiles: [],
        dirsOnly: false,
        git: { worktree: false, shared: false },
        resyncRequired: true,
      },
      "README.md",
    );

    assert.deepEqual(plan.reloadDirs, ["", "src", "src/ui"]);
    assert.equal(plan.reloadOpenFile, true);
    assert.equal(plan.reloadGit, true);
    assert.equal(store.hasListing(""), true);
    assert.equal(store.hasListing("src"), true);
    assert.equal(store.hasListing("src/ui"), true);
    assert.equal(store.hasListing("docs"), false);
  });
});

describe("虚拟窗口预算（5 万文件）", () => {
  it("5 万文件时 800px 视口同屏行数严格 <= 60 且滚动偏移准确", () => {
    const winTop = computeVirtualWindow(50_000, 0, 800, 26, 4);
    assert.equal(winTop.totalHeight, 50_000 * 26);
    assert.equal(winTop.start, 0);
    assert.ok(winTop.end - winTop.start <= 60, `got ${winTop.end - winTop.start}`);

    const winMid = computeVirtualWindow(50_000, 25_000 * 26, 800, 26, 4);
    assert.equal(winMid.start, 24_996);
    assert.equal(winMid.offsetY, 24_996 * 26);
    assert.ok(winMid.end - winMid.start <= 60, `got ${winMid.end - winMid.start}`);
  });
});

describe("共用路径前缀树与键盘树导航基元", () => {
  it("buildPathTrie 与 compactTrieChain 准确统计叶子数、合并纯单子目录链，但含直接叶子时不合并", () => {
    const trie = buildPathTrie("local", ["a/b/c/x", "a/b/c/y", "top"], (s) => s.split("/"));
    assert.equal(trie.leafCount, 3);
    const aNode = trie.children.get("a")!;
    const comp = compactTrieChain(aNode);
    assert.equal(comp.label, "a/b/c");
    assert.deepEqual(comp.compactIds, ["local:a", "local:a/b", "local:a/b/c"]);
    assert.equal(comp.node.leafCount, 2);

    // 某目录既有直接叶子（p/leaf）又有唯一子目录（p/sub/x）时，绝不能跳过 p 合并，否则 p/leaf 会丢失
    const mixed = buildPathTrie("local", ["p/leaf", "p/sub/x"], (s) => s.split("/"));
    const pNode = mixed.children.get("p")!;
    const mixedComp = compactTrieChain(pNode);
    assert.equal(mixedComp.label, "p");
    assert.deepEqual(mixedComp.compactIds, ["local:p"]);
  });

  it("computeTreeKeyAction 处理上下跳过提示行、左右收展与回跳父级、回车激活", () => {
    const rows = [
      { depth: 0, expandable: true, expanded: true, interactive: true },
      { depth: 1, expandable: false, expanded: false, interactive: false }, // notice
      { depth: 1, expandable: false, expanded: false, interactive: true },
      { depth: 0, expandable: true, expanded: false, interactive: true },
    ];
    assert.deepEqual(computeTreeKeyAction(rows, 0, "ArrowDown"), { type: "focus", index: 2 });
    assert.deepEqual(computeTreeKeyAction(rows, 2, "ArrowLeft"), { type: "focus", index: 0 });
    assert.deepEqual(computeTreeKeyAction(rows, 0, "ArrowLeft"), { type: "collapse", index: 0 });
    assert.deepEqual(computeTreeKeyAction(rows, 3, "ArrowRight"), { type: "expand", index: 3 });
    assert.deepEqual(computeTreeKeyAction(rows, 2, "Enter"), { type: "activate", index: 2 });
  });
});

it("数据换了一批后焦点落回哪一行：按 key 找回同一行，找不到留在原位，变短了落到末尾", () => {
  const key = (r: { path: string }) => r.path;
  const before = { path: "src" };
  // 原位就是它（展开自己，下面多出几行）
  assert.equal(rowToRefocus([{ path: "a" }, { path: "src" }, { path: "src/x" }], 1, before, key), 1);
  // 上面多了两行，它被挤到后面
  assert.equal(rowToRefocus([{ path: "new1" }, { path: "new2" }, { path: "a" }, { path: "src" }], 1, before, key), 3);
  // 它没了：留在原来的位置
  assert.equal(rowToRefocus([{ path: "a" }, { path: "b" }, { path: "c" }], 1, before, key), 1);
  // 列表变短：落到最后一行
  assert.equal(rowToRefocus([{ path: "a" }], 4, before, key), 0);
  // 没给 keyOf：按位置
  assert.equal(rowToRefocus([{ path: "new" }, { path: "a" }, { path: "src" }], 1, before), 1);
  assert.equal(rowToRefocus([], 1, before, key), -1);
});

describe(".gitignore 规则：字符类、** 和怪规则", () => {
  const ignored = (rulesText: string, path: string, isDir = false) => isPathIgnoredByRules(path, isDir, parseGitIgnore(rulesText));

  it("字符类生效：*.py[cod]、[Bb]in/、[!a]、区间", () => {
    assert.equal(ignored("*.py[cod]", "pkg/__pycache__/x.pyc"), true);
    assert.equal(ignored("*.py[cod]", "x.pyo"), true);
    assert.equal(ignored("*.py[cod]", "x.py"), false);
    assert.equal(ignored("*.py[cod]", "x.pyx"), false);
    assert.equal(ignored("[Bb]in/", "Bin", true), true);
    assert.equal(ignored("[Bb]in/", "bin", true), true);
    assert.equal(ignored("[Bb]in/", "bin", false), false, "带尾斜杠的只管目录");
    assert.equal(ignored("*.[oa]", "lib/x.o"), true);
    assert.equal(ignored("file[0-9].txt", "file7.txt"), true);
    assert.equal(ignored("file[0-9].txt", "filex.txt"), false);
    assert.equal(ignored("[!a]bc", "xbc"), true);
    assert.equal(ignored("[!a]bc", "abc"), false);
    // 没闭合的 [ 就是个普通字符
    assert.equal(ignored("a[b", "a[b"), true);
  });

  it("带目录的规则、** 和转义", () => {
    assert.equal(ignored("/dist", "dist", true), true);
    assert.equal(ignored("/dist", "pkg/dist", true), false);
    assert.equal(ignored("docs/*.md", "docs/a.md"), true);
    assert.equal(ignored("docs/*.md", "docs/sub/a.md"), false, "* 不跨目录");
    assert.equal(ignored("**/logs", "a/b/logs", true), true);
    assert.equal(ignored("**/logs", "logs", true), true);
    assert.equal(ignored("build/**", "build/a/b.js"), true);
    assert.equal(ignored("build/**", "build/x.js"), true);
    assert.equal(ignored("build/**", "build", true), false, "a/** 是里面的东西，不含它自己");
    assert.equal(ignored("a/**/b", "a/b"), true);
    assert.equal(ignored("a/**/b", "a/x/y/b"), true);
    assert.equal(ignored("a/**/b", "a/x/c"), false);
    assert.equal(ignored("\\#notes", "#notes"), true);
    assert.equal(ignored("name\\ ", "name "), true, "转义的行尾空格是规则的一部分");
    assert.equal(ignored("name   ", "name"), true, "没转义的行尾空格不算");
    assert.equal(ignored("*.log\n!keep.log", "keep.log"), false);
  });

  it("连着十几个 * 的规则不会把页面卡死（以前编成的正则 40 个字符的文件名 6 秒跑不完）", () => {
    const rules = parseGitIgnore(`${"*a".repeat(12)}!\n${"*[ab]".repeat(12)}!`);
    const start = performance.now();
    for (let i = 0; i < 200; i++) assert.equal(isPathIgnoredByRules(`dir/${"a".repeat(60)}`, false, rules), false);
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `用了 ${Math.round(ms)} ms`);
    assert.equal(isPathIgnoredByRules(`${"a".repeat(60)}!`, false, rules), true);
  });
});

describe("列表的键盘导航：按下标取行、翻页、Tab 停靠点、就近滚动", () => {
  // 0..49 共 50 行，第 5、6 行是不可交互的提示行
  const rowAt = (i: number) => (i >= 0 && i < 50 ? { depth: 0, expandable: false, expanded: false, interactive: i !== 5 && i !== 6 } : undefined);

  it("computeTreeKeyActionAt：只问当前行附近的行，不要整份行数组", () => {
    const asked: number[] = [];
    const spy = (i: number) => { asked.push(i); return rowAt(i); };
    assert.deepEqual(computeTreeKeyActionAt(50, spy, 4, "ArrowDown"), { type: "focus", index: 7 });
    assert.ok(asked.length <= 5, `问了 ${asked.length} 行`);
    assert.deepEqual(computeTreeKeyActionAt(50, rowAt, 7, "ArrowUp"), { type: "focus", index: 4 });
    assert.equal(computeTreeKeyActionAt(50, rowAt, 49, "ArrowDown"), null);
    assert.equal(computeTreeKeyActionAt(50, rowAt, 99, "ArrowDown"), null);
  });

  it("PageDown / PageUp 一次挪一页，落在提示行上就近找，到头就停在头上", () => {
    assert.deepEqual(computeTreeKeyActionAt(50, rowAt, 10, "PageDown", 12), { type: "focus", index: 22 });
    assert.deepEqual(computeTreeKeyActionAt(50, rowAt, 45, "PageDown", 12), { type: "focus", index: 49 });
    assert.deepEqual(computeTreeKeyActionAt(50, rowAt, 17, "PageUp", 12), { type: "focus", index: 4 }, "第 5 行是提示行，顺着方向找到第 4 行");
    assert.deepEqual(computeTreeKeyActionAt(50, rowAt, 3, "PageUp", 12), { type: "focus", index: 0 });
    assert.equal(computeTreeKeyActionAt(50, rowAt, 0, "PageUp", 12), null);
  });

  it("pickTabStop：上次聚焦的行还挂着就是它，滚走了是挂着的第一条能聚焦的；一条都没有回 -1", () => {
    const focusable = (i: number) => i !== 5 && i !== 6;
    assert.equal(pickTabStop(0, 30, 12, focusable), 12);
    assert.equal(pickTabStop(20, 50, 12, focusable), 20, "停靠的那一行滚出去了");
    assert.equal(pickTabStop(5, 30, 5, focusable), 7, "停靠点落在提示行上：换成第一条能聚焦的");
    assert.equal(pickTabStop(5, 7, 0, focusable), -1);
    assert.equal(pickTabStop(0, 0, 0, focusable), -1);
  });

  it("nearestScrollTop：看得见就不动，在上面贴顶，在下面贴底", () => {
    // 行高 24，视口 240（10 行），现在滚到 240（第 10–19 行）
    assert.equal(nearestScrollTop(12, 24, 240, 240), 240);
    assert.equal(nearestScrollTop(9, 24, 240, 240), 216);
    assert.equal(nearestScrollTop(20, 24, 240, 240), 264);
    assert.equal(nearestScrollTop(19, 24, 240, 240), 240, "最后一行整行看得见");
    assert.equal(nearestScrollTop(0, 24, 240, 240), 0);
  });
});
