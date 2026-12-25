import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceRef } from "../sdk/deskmate.ts";
import {
  normalizeCommitBody,
  planCommitBranchesView,
  resolveCommitBranchClick,
} from "./commit-detail.ts";
import { HEAD_ROW_ID } from "./ref-tree.ts";

const mkRef = (name: string, opts: Partial<WorkspaceRef> = {}): WorkspaceRef => ({
  name,
  remote: false,
  oid: "abcdef1234567890",
  current: false,
  ...opts,
});

describe("commit-detail 提交正文与所属分支纯逻辑", () => {
  it("normalizeCommitBody 统一 CRLF、去尾空行并保留缩进与内部空行", () => {
    assert.equal(normalizeCommitBody(""), "");
    assert.equal(normalizeCommitBody("  \r\n\n "), "");
    assert.equal(
      normalizeCommitBody("背景说明：\r\n  - 保留缩进\r\n\r\n第二段。\r\n\r\n"),
      "背景说明：\n  - 保留缩进\n\n第二段。",
    );
  });

  it("planCommitBranchesView：后台没查出来（branchesTotal 为 -1）照实说，不写成不在任何分支中", () => {
    const unknown = planCommitBranchesView({ branches: [], branchesTotal: -1, expanded: false });
    assert.match(unknown.headerText, /没查出来/);
    assert.deepEqual(unknown.shown, []);
    // 真的不在任何分支里还是原来的说法
    assert.equal(planCommitBranchesView({ branches: [], branchesTotal: 0, expanded: false }).headerText, "不在任何分支中");
  });

  it("planCommitBranchesView 在分支多于预览数时支持收起/展开，并在 branchesTotal 更大时说明截断", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => (i === 0 ? "HEAD" : `feat/b-${i}`));

    const collapsed = planCommitBranchesView({ branches: fifty, branchesTotal: 60, expanded: false });
    assert.equal(collapsed.total, 60);
    assert.equal(collapsed.headerText, "在 60 个分支中：");
    assert.equal(collapsed.shown.length, 5);
    assert.equal(collapsed.canExpand, true);
    assert.equal(collapsed.canCollapse, false);
    assert.equal(collapsed.overflowCount, 10);
    assert.equal(collapsed.overflowNote, null);

    const expanded = planCommitBranchesView({ branches: fifty, branchesTotal: 60, expanded: true });
    assert.equal(expanded.shown.length, 50);
    assert.equal(expanded.canExpand, false);
    assert.equal(expanded.canCollapse, true);
    assert.equal(expanded.overflowNote, "仅列出前 50 个（共 60 个分支）");

    // 少量分支不出现展开/收起；但若总数仍大于列出数也应标明
    const few = planCommitBranchesView({ branches: ["main", "main", "dev"], branchesTotal: 2, expanded: false });
    assert.deepEqual(few.shown, ["main", "dev"]);
    assert.equal(few.canExpand, false);
    assert.equal(few.canCollapse, false);
    assert.equal(few.overflowNote, null);

    const empty = planCommitBranchesView({ branches: [], branchesTotal: 0, expanded: false });
    assert.equal(empty.headerText, "不在任何分支中");
    assert.deepEqual(empty.shown, []);
  });

  it("resolveCommitBranchClick 准确映射 HEAD、本地、远程、remotes/ 前缀及未收录分支", () => {
    const refs: WorkspaceRef[] = [
      mkRef("main"),
      mkRef("feat/ui", { current: true }),
      mkRef("origin/main", { remote: true }),
    ];

    const headHit = resolveCommitBranchClick("HEAD", refs);
    assert.equal(headHit.target, null);
    assert.equal(headHit.rowId, "local:ref:feat/ui");

    const headDetached = resolveCommitBranchClick("HEAD", [mkRef("main")]);
    assert.equal(headDetached.target, null);
    assert.equal(headDetached.rowId, HEAD_ROW_ID);

    const localHit = resolveCommitBranchClick("main", refs);
    assert.deepEqual(localHit.target, { kind: "branch", ref: "main", label: "main", remote: false });
    assert.equal(localHit.rowId, "local:ref:main");

    const curHit = resolveCommitBranchClick("feat/ui", refs);
    assert.equal(curHit.target, null);
    assert.equal(curHit.rowId, "local:ref:feat/ui");

    const remoteHit = resolveCommitBranchClick("remotes/origin/main", refs);
    assert.deepEqual(remoteHit.target, { kind: "branch", ref: "origin/main", label: "origin/main", remote: true });
    assert.equal(remoteHit.rowId, "remote:ref:origin/main");

    const unknownHit = resolveCommitBranchClick("release/v2", refs);
    assert.deepEqual(unknownHit.target, { kind: "branch", ref: "release/v2", label: "release/v2", remote: false });
    assert.equal(unknownHit.rowId, null);
  });
});
