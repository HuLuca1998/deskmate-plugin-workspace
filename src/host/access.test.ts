import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { list, read, stat } from "./access.ts";
import { apiCode, fixture } from "../../test/workspace-fixture.ts";

test("读取：目录优先、码点排序、链接不跟随、流式截断", async (t) => {
  const f = fixture(t);
  f.write("z", "z");
  f.write("B", "b");
  f.write("a", "a");
  mkdirSync(path.join(f.root, "zz-dir"));
  symlinkSync(path.join(f.root, "B"), path.join(f.root, "link"));
  const all = await list(f.root, "");
  assert.deepEqual(
    all.entries.map((e) => e.name),
    ["zz-dir", "B", "a", "link", "z"],
  );
  assert.deepEqual(
    all.entries.find((e) => e.name === "link"),
    { name: "link", kind: "symlink" },
  );
  assert.equal(all.entries[1]?.size, 1);
  assert.equal(all.truncated, false);
  const limited = await list(f.root, "", { limit: 2 });
  assert.equal(limited.entries.length, 2);
  assert.equal(limited.truncated, true);
  assert.equal((await list(f.root, "", { limit: 5 })).truncated, false);
  await assert.rejects(list(f.root, "B"), apiCode(42204));
});
test("读取：stat 缺失、数量边界、越界不能伪装 missing", async (t) => {
  const f = fixture(t);
  f.write("file", "abc");
  const result = await stat(f.root, ["file", "missing"]);
  assert.deepEqual(result[1], { path: "missing", missing: true });
  assert.equal(
    "size" in (result[0] ?? {}) && (result[0] as { size: number }).size,
    3,
  );
  await assert.rejects(
    stat(f.root, Array(201).fill("file")),
    apiCode(40001, "paths"),
  );
  await assert.rejects(stat(f.root, ["../missing"]), apiCode(40005));
});
test("读取：截断、二进制检测、目录拒绝、读取上限", async (t) => {
  const f = fixture(t);
  f.write("file", Buffer.from([65, 0, 66, 67]));
  const result = await read(f.root, "file", { maxBytes: 3 });
  assert.deepEqual(result.bytes, Buffer.from([65, 0, 66]));
  assert.equal(result.size, 4);
  assert.equal(result.truncated, true);
  assert.equal(result.binary, true);
  assert.equal((await read(f.root, "file", { maxBytes: 1 })).binary, false);
  await assert.rejects(read(f.root, "."), apiCode(42204));
  f.write("big", Buffer.alloc(9 * 1024 ** 2, 65));
  assert.equal(
    (await read(f.root, "big", { maxBytes: 20 * 1024 ** 2 })).bytes.length,
    8 * 1024 ** 2,
  );
  f.write(
    "late-nul",
    Buffer.concat([Buffer.alloc(8000, 65), Buffer.from([0])]),
  );
  assert.equal((await read(f.root, "late-nul")).binary, false);
});
test("读取：FIFO 非阻塞打开并抛 notFile", { timeout: 2000 }, async (t) => {
  const f = fixture(t);
  execFileSync("mkfifo", [path.join(f.root, "pipe")]);
  // 隔离进程使变异轮即使卡在 open 也能被精确清理，不遗留线程或 FIFO。
  const source = `import {read} from ${JSON.stringify(new URL("./access.ts", import.meta.url).href)};try {await read(process.argv[1], 'pipe');process.exitCode=2;}catch(e){process.exitCode=e.def?.code===42204?0:3;}`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", source, f.root],
    { stdio: "ignore" },
  );
  t.after(() => child.kill("SIGKILL"));
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
    child.on("exit", (exit) => {
      clearTimeout(timer);
      resolve(exit);
    });
  });
  assert.equal(code, 0, "FIFO read 必须在 2 秒内拒绝，不能卡住");
});
test("读取：中止保留 signal.reason，默认中止为 AbortError", async (t) => {
  const f = fixture(t);
  f.write("file", "abc");
  const c = new AbortController();
  c.abort();
  await assert.rejects(read(f.root, "file", { signal: c.signal }), {
    name: "AbortError",
  });
  const pending = new AbortController();
  const reason = new Error("停止读取");
  const task = read(f.root, "file", { signal: pending.signal });
  pending.abort(reason);
  await assert.rejects(task, (e) => e === reason);
});

test("列目录：途中被删掉的条目跳过，不让整层报找不到；目录和链接不用再 lstat", async (t) => {
  const f = fixture(t);
  f.write("keep.txt", "k");
  f.write("gone.tmp", "g");
  mkdirSync(path.join(f.root, "dir"));
  symlinkSync(path.join(f.root, "keep.txt"), path.join(f.root, "link"));
  const asked: string[] = [];
  // 假装 gone.tmp 在 opendir 之后、lstat 之前被删了
  const flaky: typeof lstat = (async (p: string) => {
    asked.push(path.basename(p));
    if (path.basename(p) === "gone.tmp") throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return lstat(p);
  }) as typeof lstat;
  const listing = await list(f.root, "", { lstat: flaky });
  assert.deepEqual(listing.entries.map((e) => [e.name, e.kind]), [["dir", "dir"], ["keep.txt", "file"], ["link", "symlink"]]);
  assert.deepEqual(asked.sort(), ["gone.tmp", "keep.txt"]);
  // 别的错误不吞
  const broken: typeof lstat = (async () => { throw Object.assign(new Error("io"), { code: "EIO" }); }) as typeof lstat;
  await assert.rejects(list(f.root, "", { lstat: broken }), apiCode(50000));
});
test("列目录：没有权限读的目录说没有权限，不是「操作失败请重试」", { skip: process.getuid?.() === 0 }, async (t) => {
  const f = fixture(t);
  const locked = path.join(f.root, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    await assert.rejects(list(f.root, "locked"), apiCode(40301));
  } finally {
    // 还回去，不然临时目录删不掉
    chmodSync(locked, 0o755);
  }
});
