import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { ApiError } from "../src/host/errors.ts";
import { gitEnv } from "../src/host/git-run.ts";

/** 每个测试独占真实临时目录，失败时也清理。 */
export function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "dm-ws-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        env: gitEnv(process.env),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const write = (name: string, value: string | Buffer) =>
    writeFileSync(path.join(root, name), value);
  const init = () => {
    git("init", "-q", "-b", "main");
  };
  const commit = (message = "initial") => {
    git("add", ".");
    git("commit", "-qm", message);
  };
  return { root, git, write, init, commit };
}
/** 断言宿主错误码及可选字段。 */
export function apiCode(code: number, field?: string) {
  return (e: unknown) =>
    e instanceof ApiError &&
    e.def.code === code &&
    (field === undefined || e.params.field === field);
}
