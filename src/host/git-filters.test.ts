import assert from "node:assert/strict";
import { chmodSync, existsSync, utimesSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { GitReader } from "./git.ts";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";

for (const driver of ["evil", "a.b=c"]) {
  test(`GitReader 安全：${driver} 的 process、clean、required 每次现取且不执行`, async (t) => {
    const f = fixture(t);
    const tools = fixture(t);
    f.init();
    f.write("file", "before\n");
    f.write(".gitattributes", `* filter=${driver}\n`);
    f.commit();
    const reader = new GitReader({});
    const r = await reader.repo(f.root);
    // 先查一次无过滤器配置，随后改配置；不能复用空的覆盖缓存。
    await reader.status(r);
    await reader.numstat(r);
    await reader.diff(r, "file");
    const marker = path.join(tools.root, "marker");
    const script = path.join(tools.root, "evil");
    tools.write("evil", `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(script, 0o755);
    f.git("config", `filter.${driver}.process`, script);
    f.git("config", `filter.${driver}.clean`, script);
    f.git("config", `filter.${driver}.smudge`, script);
    f.git("config", `filter.${driver}.required`, "true");
    f.write("file", "after changed size\n");
    const changed = new Date(Date.now() + 2000);
    utimesSync(path.join(f.root, "file"), changed, changed);
    const status = await reader.status(r);
    assert.equal(status.files.find((x) => x.path === "file")?.y, "M");
    assert.equal(existsSync(marker), false, "status 不得执行过滤器");
    const numstat = await reader.numstat(r);
    assert.equal(numstat.find((x) => x.path === "file")?.added, 1);
    assert.equal(existsSync(marker), false, "numstat 不得执行过滤器");
    assert.match((await reader.diff(r, "file")).patch, /after changed size/);
    assert.equal(existsSync(marker), false, "diff 不得执行过滤器");
    // process 清空后，clean 仍不能被当作后备程序执行。
    f.git("config", "--unset", `filter.${driver}.process`);
    await reader.status(r);
    await reader.numstat(r);
    await reader.diff(r, "file");
    assert.equal(existsSync(marker), false, "clean 后备也必须禁用");
  });
}
test("GitReader 安全：读取过滤器配置失败不能当成没有配置", async (t) => {
  const f = fixture(t);
  f.init();
  f.write("file", "before\n");
  f.commit();
  const setup = new GitReader({});
  const r = await setup.repo(f.root);
  const script = path.join(f.root, "bad-config");
  f.write("bad-config", "#!/bin/sh\nprintf 'config failed\\n' >&2\nexit 2\n");
  chmodSync(script, 0o755);
  await assert.rejects(
    new GitReader({ git: script }).status(r),
    apiCode(50211),
  );
});
