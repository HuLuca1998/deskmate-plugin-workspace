import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceNumstat } from "../sdk/deskmate.ts";
import {
  defaultExpandedCommitDirs,
  flattenCommitFileTree,
  toggleCommitDirNode,
  planFilesRender,
} from "./commit-file-tree.ts";

describe("commit-file-tree 提交变更文件目录树", () => {
  const sample: WorkspaceNumstat[] = [
    { path: "README.md", added: 3, deleted: 1 },
    { path: "src/core/alpha/a.ts", added: 10, deleted: 2 },
    { path: "src/core/alpha/b.ts", origPath: "src/core/alpha/old.ts", added: 5, deleted: 5 },
    { path: "assets/logo.png", added: null, deleted: null },
  ];

  it("按目录分层、合并单孩子目录链、统计每层真实文件数并支持折叠展开", () => {
    const expanded = defaultExpandedCommitDirs(sample);
    // <= 30 个文件默认全部展开
    const flat = flattenCommitFileTree(sample, expanded);
    const shape = flat.rows.map((r) =>
      r.kind === "dir" ? ["dir", r.label, r.depth, r.fileCount, r.expanded] : ["file", r.name, r.depth, r.origName],
    );
    assert.deepEqual(shape, [
      ["dir", "assets", 0, 1, true],
      ["file", "logo.png", 1, undefined],
      ["dir", "src/core/alpha", 0, 2, true],
      ["file", "a.ts", 1, undefined],
      ["file", "b.ts", 1, "old.ts"],
      ["file", "README.md", 0, undefined],
    ]);

    // 折叠压缩链 src/core/alpha 一次收起整条链
    const srcDir = flat.rows.find((r) => r.kind === "dir" && r.label === "src/core/alpha");
    assert.ok(srcDir && srcDir.kind === "dir");
    assert.equal(toggleCommitDirNode(expanded, srcDir), false);
    const afterCollapse = flattenCommitFileTree(sample, expanded);
    assert.equal(afterCollapse.rows.some((r) => r.kind === "file" && r.name === "a.ts"), false);
    // 即使折叠，allDirIds 仍保留全部目录 ID 供「全部展开」使用
    assert.deepEqual(afterCollapse.allDirIds, flat.allDirIds);

    // 再切一次全部展开回来
    assert.equal(toggleCommitDirNode(expanded, srcDir), true);
    assert.equal(flattenCommitFileTree(sample, expanded).rows.length, flat.rows.length);
  });

  it("超过 30 个文件时默认只展开首层目录，200 个文件构建与扁平化快速无误", () => {
    const many: WorkspaceNumstat[] = [];
    for (let i = 0; i < 200; i++) {
      many.push({ path: `pkg/sub-${i % 5}/deep/file-${i}.ts`, added: i, deleted: 1 });
    }
    const expanded = defaultExpandedCommitDirs(many);
    const flat = flattenCommitFileTree(many, expanded);
    // 顶层 pkg 展开，子目录 sub-0/deep .. sub-4/deep 默认折叠
    const dirRows = flat.rows.filter((r) => r.kind === "dir");
    assert.equal(dirRows[0]?.label, "pkg");
    assert.equal(dirRows[0]?.fileCount, 200);
    assert.equal(dirRows[0]?.expanded, true);
    assert.equal(dirRows.length, 6); // pkg + 5 个子目录
    assert.equal(flat.rows.filter((r) => r.kind === "file").length, 0);

    // 全部展开后 200 个文件全部出现
    const expandedAll = flattenCommitFileTree(many, new Set(flat.allDirIds));
    assert.equal(expandedAll.rows.filter((r) => r.kind === "file").length, 200);
  });
});

describe("变更文件树的重画", () => {
  it("planFilesRender：同一次提交同一份列表不动；重新读过的保留滚动位置；换了提交才从头看", () => {
    const files = [{ path: "a" }];
    assert.equal(planFilesRender({ owner: "abc", files, hasList: true }, { owner: "abc", files }), "keep");
    assert.equal(planFilesRender({ owner: "abc", files, hasList: true }, { owner: "abc", files: [...files] }), "keep-scroll");
    assert.equal(planFilesRender({ owner: "abc", files, hasList: false }, { owner: "abc", files }), "keep-scroll", "列表没画着（刚才是加载中）就得画");
    assert.equal(planFilesRender({ owner: "abc", files, hasList: true }, { owner: "def", files }), "reset");
  });
});
