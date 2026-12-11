import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { TestContext } from "node:test";
import test from "node:test";
import type { Notice } from "./watch.ts";
import { ProjectWatch } from "./watch.ts";

class BrokenStream extends EventEmitter {
  closed = false;
  close() {
    this.closed = true;
  }
}
function brokenWatch(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const streams: BrokenStream[] = [];
  const notices: Notice[] = [];
  const watcher = new ProjectWatch({
    root: "/project",
    batchMs: 1,
    watch: () => {
      const stream = new BrokenStream();
      streams.push(stream);
      setTimeout(() => {
        if (!stream.closed) stream.emit("error", new Error("立即断流"));
      }, 1);
      return stream;
    },
  });
  t.after(() => watcher.dispose());
  const off = watcher.subscribe((n) => notices.push(n));
  const tick = (ms: number) => {
    for (let i = 0; i < ms; i++) t.mock.timers.tick(1);
  };
  return { streams, notices, watcher, off, tick };
}
test("监听退避：十秒内第三次重建停止开流，五秒冷却后才重试", (t) => {
  const f = brokenWatch(t);
  f.tick(100);
  assert.equal(f.streams.length, 3, "立即出错的流不能无限重建");
  assert.ok(f.streams.every((s) => s.closed));
  assert.equal(f.notices.length, 3);
  assert.equal(f.notices.at(-1)?.resyncRequired, true);
  f.tick(4902);
  assert.equal(f.streams.length, 3);
  f.tick(1);
  assert.equal(f.streams.length, 4, "五秒后且仍有订阅才重试");
  f.tick(4997);
  assert.equal(f.streams.length, 4, "十秒窗口内开流次数有上限");
  f.tick(10);
  assert.equal(f.streams.length, 6, "旧错误过十秒后不再累计到当前窗口");
});
for (const action of ["退订", "dispose"]) {
  test(`监听退避：${action} 清除冷却定时器，之后不会重新开流`, (t) => {
    const f = brokenWatch(t);
    f.tick(3);
    assert.equal(f.streams.length, 3);
    if (action === "退订") f.off();
    else f.watcher.dispose();
    f.tick(20000);
    assert.equal(f.streams.length, 3);
    assert.ok(f.streams.every((s) => s.closed));
    if (action === "退订") {
      f.watcher.subscribe((n) => f.notices.push(n));
      f.tick(3);
      assert.equal(f.streams.length, 6, "重新订阅开启新监听周期");
    }
  });
}
