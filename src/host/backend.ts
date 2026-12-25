import path from "node:path";
import type { CommandContext } from "../sdk/deskmate.ts";
import * as access from "./access.ts";
import { ChangeChecker } from "./changes.ts";
import { readContent } from "./content.ts";
import { decodeText } from "./decode.ts";
import { ApiError, ERRORS } from "./errors.ts";
import { GitReader, repoView, type RepoInfo } from "./git.ts";
import { GitWriter } from "./git-write.ts";
import { openWithDefault, revealInFinder } from "./open-system.ts";
import { realRoot } from "./paths.ts";
import { PushPlans } from "./pushes.ts";

/**
 * 页面调的命令（插件接口 3.0，adr-034）：一次调用一条命令，宿主有调用才起进程、闲 30 秒就退。
 * 每条命令现查项目列表、现读文件和 git，不靠上一次调用留在内存里的东西；
 * 进程里留着的（同样的查询并成一次、仓库信息、上次的 status）只是缓存，换个新进程照样对。
 */

/** 命令用到的那几样 ctx */
export type WorkspaceContext = Pick<CommandContext, "projects" | "log" | "signal" | "cacheDir">;
export type WorkspaceCommand = (params: unknown, ctx: WorkspaceContext) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ApiError(ERRORS.invalid, { field: "params" });
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 4096 || value.includes("\0"))
    throw new ApiError(ERRORS.invalid, { field });
  return value;
}

function integer(value: unknown, field: string, max: number, min = 1): number | undefined {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new ApiError(ERRORS.invalid, { field });
  return value;
}

function boolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new ApiError(ERRORS.invalid, { field });
}

/** 按 id 现查项目：项目可能刚被改了路径、删掉 */
export async function findProject(ctx: Pick<CommandContext, "projects">, id: string) {
  const match = (await ctx.projects.list()).find((entry) => entry.id === id);
  if (!match || !path.isAbsolute(match.path)) throw new ApiError(ERRORS.chatProjectNotFound, { id });
  return match;
}

/**
 * 命令的回答：出错不抛，回 { workspaceError }——宿主只把错误的那句话带给页面，
 * 页面要错误码和参数（不是仓库、文件太大、路径不对）才能显示对的状态。
 */
async function respond(ctx: WorkspaceContext, run: () => unknown) {
  try {
    const result = await run();
    // 文本、路径中的转义字符会让 JSON 大于 git 输出或文件字节数。
    if (result !== undefined && Buffer.byteLength(JSON.stringify(result)) > 7 * 1024 ** 2)
      throw new ApiError(ERRORS.tooLarge);
    return result ?? null;
  } catch (error) {
    if (!(error instanceof ApiError)) ctx.log(error);
    const e = error instanceof ApiError ? error : new ApiError(ERRORS.internal);
    return { workspaceError: { code: e.code, message: e.message, params: e.params } };
  }
}

/** 清单里给长命令的超时（秒）：联网的 git 一步最多 2 分钟，推送前后还要问几次远端 */
export const COMMAND_TIMEOUTS: Readonly<Record<string, number>> = {
  "git.update": 300,
  "git.pushPreview": 300,
  "git.push": 600,
};

export function workspaceCommands(): Record<string, WorkspaceCommand> {
  const git = new GitReader({});
  const writer = new GitWriter();
  const changes = new ChangeChecker({ git });
  /** 同一进程里同时来的同样查询（三个视图一起拉 status）并成一次 */
  const flights = new Map<string, Promise<unknown>>();
  const commands: Record<string, WorkspaceCommand> = {};

  const handle = (name: string, run: (r: Record<string, unknown>, ctx: WorkspaceContext) => unknown) => {
    commands[name] = (params, ctx) => respond(ctx, () => run(record(params), ctx));
  };
  const root = async (r: Record<string, unknown>, ctx: WorkspaceContext) =>
    realRoot((await findProject(ctx, text(r.project, "project"))).path);
  const files = (name: string, run: (dir: string, r: Record<string, unknown>, ctx: WorkspaceContext) => unknown) =>
    handle(`workspace.${name}`, async (r, ctx) => run(await root(r, ctx), r, ctx));
  const query = (name: string, run: (reader: GitReader, repo: RepoInfo, r: Record<string, unknown>) => unknown) =>
    handle(`git.${name}`, async (r, ctx) => {
      const dir = await root(r, ctx);
      const key = JSON.stringify([dir, name, r]);
      const existing = flights.get(key);
      if (existing) return existing;
      const reader = git.withSignal(ctx.signal);
      const pending = Promise.resolve()
        .then(async () => run(reader, await reader.repo(dir), r))
        .finally(() => flights.delete(key));
      flights.set(key, pending);
      return pending;
    });

  handle("workspace.projects", async (_r, ctx) => (await ctx.projects.list()).map(({ id, name }) => ({ id, name })));
  files("list", (dir, r) => access.list(dir, text(r.dir ?? "", "dir"), { limit: integer(r.limit, "limit", 20000) }));
  files("stat", (dir, r) => {
    if (!Array.isArray(r.paths)) throw new ApiError(ERRORS.invalid, { field: "paths" });
    return access.stat(dir, r.paths.map((p) => text(p, "paths")));
  });
  files("read", async (dir, r, ctx) => {
    const result = await access.read(dir, text(r.path, "path"), {
      maxBytes: integer(r.maxBytes, "maxBytes", 8 * 1024 ** 2),
      signal: ctx.signal,
    });
    if (result.binary) return { binary: true, size: result.size };
    // 不是 UTF-8 的（GBK 老文件）带上 encoding，页面在横幅里说明；是 UTF-8 的不带这个字段
    return { binary: false, size: result.size, ...decodeText(result.bytes, result.truncated), truncated: result.truncated };
  });
  files("content", (dir, r) => readContent(dir, text(r.path, "path")));
  files("openDefault", (dir, r) => openWithDefault(dir, text(r.path, "path")));
  files("reveal", (dir, r) => revealInFinder(dir, text(r.path, "path")));
  // 页面看得见时每 1.5 秒来一次：便宜地看项目变没变（见 changes.ts）
  files("changes", (dir, r, ctx) => changes.check(text(r.project, "project"), dir, r, ctx.signal));

  query("repo", (_g, repo) => repoView(repo));
  query("status", (g, repo) => g.status(repo));
  query("log", (g, repo, r) =>
    g.log(repo, {
      limit: integer(r.limit, "limit", 200),
      skip: integer(r.skip, "skip", Number.MAX_SAFE_INTEGER, 0),
      ref: r.ref === undefined ? undefined : text(r.ref, "ref"),
    }));
  query("commit", (g, repo, r) => g.commit(repo, text(r.commit, "commit")));
  query("commitFiles", (g, repo, r) => g.commitFiles(repo, text(r.commit, "commit")));
  query("refs", (g, repo) => g.refs(repo));
  query("worktrees", (g, repo) => g.worktrees(repo));
  query("stashes", (g, repo) => g.stashes(repo));
  query("numstat", (g, repo, r) => g.numstat(repo, { staged: boolean(r.staged, "staged") }));
  query("diff", (g, repo, r) =>
    g.diff(repo, text(r.path, "path"), {
      staged: boolean(r.staged, "staged"),
      commit: r.commit === undefined ? undefined : text(r.commit, "commit"),
      origPath: r.origPath === undefined ? undefined : text(r.origPath, "origPath"),
    }));

  // 写操作（adr-025）：联网的长命令，清单里放宽了超时；页面的 call 一直等到它做完
  handle("git.update", async (r, ctx) => {
    const repo = await git.withSignal(ctx.signal).repo(await root(r, ctx));
    return writer.withSignal(ctx.signal).update(repo, text(r.branch, "branch"));
  });
  handle("git.pushPreview", async (r, ctx) => {
    const target = await findProject(ctx, text(r.project, "project"));
    const repo = await git.withSignal(ctx.signal).repo(await realRoot(target.path));
    const plan = await writer.withSignal(ctx.signal).pushPlan(repo, text(r.branch, "branch"));
    return new PushPlans(ctx.cacheDir).preview(target, repo.root, plan);
  });
  handle("git.pushCancel", async (r, ctx) => {
    await new PushPlans(ctx.cacheDir).cancel(text(r.requestId, "requestId"));
    return null;
  });
  handle("git.push", async (r, ctx) => {
    const force = boolean(r.force, "force") ?? false;
    const repo = await git.withSignal(ctx.signal).repo(await root(r, ctx));
    const plan = await new PushPlans(ctx.cacheDir).take(
      text(r.requestId, "requestId"),
      text(r.project, "project"),
      repo.root,
      text(r.branch, "branch"),
    );
    if (!plan) return { status: "stale" };
    return writer.withSignal(ctx.signal).push(repo, plan, force);
  });

  return commands;
}
