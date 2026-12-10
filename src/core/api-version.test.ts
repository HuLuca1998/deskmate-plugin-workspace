import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isApiAtLeast, parseSemver, readHostApiVersion, supportsGit110, supportsGitWrite } from "./api-version.ts";

describe("api-version 宿主版本判断", () => {
  it("按数值段解析 semver，正确区分 1.9 与 1.10", () => {
    assert.deepEqual(parseSemver("1.9.0"), [1, 9, 0]);
    assert.deepEqual(parseSemver("1.10"), [1, 10, 0]);
    assert.deepEqual(parseSemver(" v1.10.2-beta.1 "), [1, 10, 2]);
    assert.equal(parseSemver(""), null);
    assert.equal(parseSemver("1"), null);
    assert.equal(parseSemver("1.x.0"), null);
    assert.equal(parseSemver(undefined), null);
  });

  it("isApiAtLeast 准确处理主/次/修订号边界与非法输入", () => {
    assert.equal(isApiAtLeast("1.9.9", 1, 10), false);
    assert.equal(isApiAtLeast("1.10.0", 1, 10), true);
    assert.equal(isApiAtLeast("1.10", 1, 10), true);
    assert.equal(isApiAtLeast("1.11.0", 1, 10), true);
    assert.equal(isApiAtLeast("2.0.0", 1, 10), true);
    assert.equal(isApiAtLeast("0.99.9", 1, 10), false);
    assert.equal(isApiAtLeast("1.10.0", 1, 10, 1), false);
    assert.equal(isApiAtLeast("1.10.1", 1, 10, 1), true);
    assert.equal(isApiAtLeast(undefined, 1, 10), false);
    assert.equal(isApiAtLeast("not-a-version", 1, 10), false);
  });

  it("supportsGit110 优先读 ctx.api.version，缺失时回落 ctx.apiVersion", () => {
    assert.equal(readHostApiVersion({ api: { version: "1.10.0" }, apiVersion: "1.9.0" }), "1.10.0");
    assert.equal(readHostApiVersion({ apiVersion: "1.10.0" }), "1.10.0");
    assert.equal(supportsGit110({ api: { version: "1.9.0" } }), false);
    assert.equal(supportsGit110({ api: { version: "1.10.0" } }), true);
    assert.equal(supportsGit110({ api: { version: "1.10.3-rc.1" } }), true);
    assert.equal(supportsGit110("1.10.0"), true);
    assert.equal(supportsGit110("1.9.5"), false);
    assert.equal(supportsGit110(undefined), false);
  });

  it("supportsGitWrite 要求版本 >= 1.10 且 granted.workspace.gitWrite 为真", () => {
    assert.equal(supportsGitWrite({ api: { version: "1.10.0", granted: { workspace: { gitWrite: true } } } }), true);
    assert.equal(supportsGitWrite({ api: { version: "1.10.0", granted: { workspace: { gitWrite: false } } } }), false);
    assert.equal(supportsGitWrite({ api: { version: "1.10.0", granted: { workspace: {} } } }), false);
    assert.equal(supportsGitWrite({ api: { version: "1.9.0", granted: { workspace: { gitWrite: true } } } }), false);
    assert.equal(supportsGitWrite(undefined), false);
  });
});
