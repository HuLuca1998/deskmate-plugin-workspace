import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceRef } from "../sdk/deskmate.ts";
import {
  buildRefContextMenu,
  formatBatchUpdateSummary,
  formatGitWriteError,
  formatPushResult,
  formatUpdateResult,
} from "./git-actions.ts";

const localRef: WorkspaceRef = { name: "feat/a", remote: false, oid: "1234567", current: false };
const remoteRef: WorkspaceRef = { name: "origin/main", remote: true, oid: "1234567", current: false };

describe("git-actions 右键菜单与写操作反馈文案", () => {
  it("本地分支展示查看/更新/推送…，远程分支绝无更新与推送", () => {
    const localMenu = buildRefContextMenu({
      target: { kind: "branch", ref: localRef },
      selectedLocalBranches: ["feat/a"],
      inMultiSelection: false,
      canBrowseHistory: true,
      canWrite: true,
      isSubdir: false,
    });
    const ids = localMenu.filter((i) => i.kind === "action").map((i) => i.id);
    assert.deepEqual(ids, ["view-history", "update-branches", "push-branch"]);

    const remoteMenu = buildRefContextMenu({
      target: { kind: "branch", ref: remoteRef },
      selectedLocalBranches: [],
      inMultiSelection: false,
      canBrowseHistory: true,
      canWrite: true,
      isSubdir: false,
    });
    assert.deepEqual(remoteMenu.filter((i) => i.kind === "action").map((i) => i.id), ["view-history"]);
  });

  it("写操作不可用或子目录项目下绝不出现写操作项", () => {
    const noWrite = buildRefContextMenu({
      target: { kind: "branch", ref: localRef },
      selectedLocalBranches: ["feat/a"],
      inMultiSelection: false,
      canBrowseHistory: true,
      canWrite: false,
      isSubdir: false,
    });
    assert.deepEqual(noWrite.filter((i) => i.kind === "action").map((i) => i.id), ["view-history"]);

    const host19 = buildRefContextMenu({
      target: { kind: "branch", ref: localRef },
      selectedLocalBranches: [],
      inMultiSelection: false,
      canBrowseHistory: false,
      canWrite: false,
      isSubdir: false,
    });
    assert.deepEqual(host19, []);

    const subdir = buildRefContextMenu({
      target: { kind: "branch", ref: localRef },
      selectedLocalBranches: ["feat/a"],
      inMultiSelection: false,
      canBrowseHistory: true,
      canWrite: true,
      isSubdir: true,
    });
    assert.equal(subdir.some((i) => i.kind === "action" && (i.id === "update-branches" || i.id === "push-branch")), false);
  });

  it("多选分支右键仅提供批量更新、不出现推送；HEAD 行与目录行菜单准确", () => {
    const multi = buildRefContextMenu({
      target: { kind: "branch", ref: localRef },
      selectedLocalBranches: ["feat/a", "main"],
      inMultiSelection: true,
      canBrowseHistory: true,
      canWrite: true,
      isSubdir: false,
    });
    const multiActions = multi.filter((i) => i.kind === "action");
    assert.deepEqual(multiActions.map((i) => i.id), ["update-branches", "clear-selection"]);
    assert.deepEqual(multiActions[0]?.branches, ["feat/a", "main"]);

    const headMenu = buildRefContextMenu({
      target: { kind: "head", currentBranch: "main", isViewingForeign: true },
      selectedLocalBranches: [],
      inMultiSelection: false,
      canBrowseHistory: true,
      canWrite: true,
      isSubdir: false,
    });
    assert.deepEqual(headMenu.filter((i) => i.kind === "action").map((i) => i.id), ["return-head", "update-branches", "push-branch"]);

    const folderMenu = buildRefContextMenu({
      target: { kind: "folder", id: "local:feat", expanded: true },
      selectedLocalBranches: [],
      inMultiSelection: false,
      canBrowseHistory: true,
      canWrite: true,
      isSubdir: false,
    });
    assert.deepEqual(folderMenu.filter((i) => i.kind === "action").map((i) => i.id), ["toggle-node", "expand-all", "collapse-all"]);
  });

  it("update / push 所有结果与 42206 错误均译为准确人话", () => {
    assert.deepEqual(formatUpdateResult("main", { status: "updated", from: "1111111", to: "abcdef12345" }), {
      tone: "ok", text: "main：已更新到 abcdef1",
    });
    assert.equal(formatUpdateResult("main", { status: "upToDate" }).text, "main：已经是最新的");
    assert.match(formatUpdateResult("main", { status: "diverged" }).text, /两边都有新提交，没有动/);
    assert.equal(formatUpdateResult("main", { status: "noUpstream" }).text, "main：没有上游");
    assert.match(formatUpdateResult("main", { status: "checkedOutElsewhere" }).text, /别的工作树正签出着它/);

    assert.equal(formatPushResult("feat/a", { status: "pushed" }).text, "feat/a：已推送");
    assert.equal(formatPushResult("feat/a", { status: "forced" }).text, "feat/a：已强制推送");
    assert.equal(formatPushResult("feat/a", { status: "cancelled" }).text, "feat/a：已取消");
    assert.match(formatPushResult("feat/a", { status: "stale" }).text, /确认之后变了/);
    assert.equal(formatPushResult("feat/a", { status: "upToDate" }).text, "feat/a：已经是最新的");
    assert.equal(formatPushResult("feat/a", { status: "rejected", detail: "non-fast-forward" }).text, "feat/a：远端没收：non-fast-forward");

    const unsafe = formatGitWriteError("main", { code: 42206, params: { key: "core.sshCommand" } });
    assert.equal(unsafe.tone, "danger");
    assert.match(unsafe.text, /core\.sshCommand/);
    assert.match(unsafe.text, /\.git\/config/);
    // 同一个错误码的另外两种情形：不说成「可能执行外部程序」
    const urls = formatGitWriteError("main", { code: 42206, params: { key: "remote.origin.pushurl", reason: "pushUrls" } });
    assert.match(urls.text, /推送地址不是恰好一个/);
    assert.doesNotMatch(urls.text, /外部程序/);
    const big = formatGitWriteError("main", { code: 42206, params: { key: "config --local", reason: "configTooLarge" } });
    assert.match(big.text, /读不全/);
    assert.doesNotMatch(big.text, /外部程序/);

    const batch = formatBatchUpdateSummary([
      formatUpdateResult("main", { status: "updated", from: "1111111", to: "2222222" }),
      formatUpdateResult("feat/a", { status: "diverged" }),
    ]);
    assert.equal(batch.tone, "warn");
    assert.match(batch.text, /已处理 2 个分支（更新 1，异常 1）/);
  });
});
