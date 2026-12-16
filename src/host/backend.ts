import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BackendContext } from "../sdk/deskmate.ts";
import * as access from "./access.ts";
import { readContent } from "./content.ts";
import { ApiError, ERRORS } from "./errors.ts";
import { GitReader, repoView, type RepoInfo } from "./git.ts";
import { GitCalls } from "./git-calls.ts";
import { GitWriter } from "./git-write.ts";
import { WorkspaceHub } from "./hub.ts";
import { openWithDefault, revealInFinder } from "./open-system.ts";
import { realRoot } from "./paths.ts";
import { PushRequests } from "./pushes.ts";
import type { Notice, WatchFactory } from "./watch.ts";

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

type WorkspaceContext = Pick<BackendContext, "projects" | "log" | "handle" | "onPresence" | "onDispose" | "broadcast">;

export function registerWorkspace(ctx: WorkspaceContext, watch?: WatchFactory) {
  const lifetime = new AbortController();
  const git = new GitReader({ signal: lifetime.signal });
  const writer = new GitWriter({ signal: lifetime.signal });
  const gitCalls = new GitCalls();
  const pushes = new PushRequests();
  const hub = new WorkspaceHub({ git, root: (key) => key.slice(key.indexOf("\0") + 1), watch, onError: ctx.log });
  const subscriptions = new Map<string, { project: string; off: () => void }>();
  const flights = new Map<string, Promise<unknown>>();
  const broadcasted = new WeakSet<Notice>();
  let generation = 0;
  let disposed = false;
  const reset = () => {
    generation++;
    subscriptions.clear();
    hub.dispose();
    pushes.dispose();
  };
  ctx.onPresence(({ open }) => { if (open === 0) reset(); });
  ctx.onDispose(() => {
    disposed = true;
    lifetime.abort();
    reset();
    gitCalls.dispose();
  });

  async function project(id: string) {
    const match = (await ctx.projects.list()).find((entry) => entry.id === id);
    if (!match || !path.isAbsolute(match.path)) throw new ApiError(ERRORS.chatProjectNotFound, { id });
    return match;
  }

  async function respond(run: () => unknown) {
    try {
      const result = await run();
      // 文本、路径中的转义字符会让 JSON 大于 git 输出或文件字节数。
      if (result !== undefined && Buffer.byteLength(JSON.stringify(result)) > 7 * 1024 ** 2)
        throw new ApiError(ERRORS.tooLarge);
      return result;
    } catch (error) {
      // runner 的 RPC 只序列化 Error.message，HTTP 错误层也会丢掉自定义字段。
      if (!(error instanceof ApiError)) ctx.log(error);
      const e = error instanceof ApiError ? error : new ApiError(ERRORS.internal);
      return { workspaceError: { code: e.code, message: e.message, params: e.params } };
    }
  }

  function handle(method: string, run: (r: Record<string, unknown>) => unknown, long = false) {
    ctx.handle(method, (params) => {
      const reply = () => respond(() => run(record(params)));
      return long ? gitCalls.run(reply) : reply();
    });
  }

  handle("git.poll", async (r) => {
    const result = await gitCalls.poll(text(r.id, "id"));
    if (result === undefined) throw new ApiError(ERRORS.notFound);
    return result;
  });

  function files(method: string, run: (root: string, r: Record<string, unknown>) => unknown) {
    handle(`workspace.${method}`, async (r) =>
      run(await realRoot((await project(text(r.project, "project"))).path), r));
  }
  function query(method: string, run: (repo: RepoInfo, r: Record<string, unknown>) => unknown, write = false) {
    handle(`git.${method}`, async (r) => {
      const root = await realRoot((await project(text(r.project, "project"))).path);
      if (write) return run(await git.repo(root), r);
      const key = JSON.stringify([root, method, r]);
      const existing = flights.get(key);
      if (existing) return existing;
      const pending = git.repo(root).then((repo) => run(repo, r)).finally(() => flights.delete(key));
      flights.set(key, pending);
      return pending;
    }, true);
  }

  ctx.handle("workspace.projects", () => respond(async () =>
    (await ctx.projects.list()).map(({ id, name }) => ({ id, name })),
  ));
  files("list", (root, r) => access.list(root, text(r.dir ?? "", "dir"), { limit: integer(r.limit, "limit", 20000) }));
  files("stat", (root, r) => {
    if (!Array.isArray(r.paths)) throw new ApiError(ERRORS.invalid, { field: "paths" });
    return access.stat(root, r.paths.map((p) => text(p, "paths")));
  });
  files("read", async (root, r) => {
    const result = await access.read(root, text(r.path, "path"), { maxBytes: integer(r.maxBytes, "maxBytes", 8 * 1024 ** 2), signal: lifetime.signal });
    return result.binary
      ? { binary: true, size: result.size }
      : { binary: false, size: result.size, text: result.bytes.toString("utf8"), truncated: result.truncated };
  });
  files("content", (root, r) => readContent(root, text(r.path, "path")));
  files("openDefault", (root, r) => openWithDefault(root, text(r.path, "path")));
  files("reveal", (root, r) => revealInFinder(root, text(r.path, "path")));
  handle("workspace.watch", async (r) => {
    const id = text(r.project, "project");
    const token = r.subscription === undefined ? randomUUID() : text(r.subscription, "subscription");
    const current = generation;
    const root = await realRoot((await project(id)).path);
    if (disposed || current !== generation || subscriptions.has(token)) return null;
    subscriptions.set(token, {
      project: id,
      off: hub.subscribe(`${id}\0${root}`, id, (notice) => {
        // 同一项目的多个订阅收到同一个 Notice，页面广播只需发一次。
        if (broadcasted.has(notice)) return;
        broadcasted.add(notice);
        void ctx.broadcast("workspace.changed", { project: id, ...notice }).catch(ctx.log);
      }),
    });
    return null;
  });
  handle("workspace.unwatch", (r) => {
    const id = text(r.project, "project");
    const token = r.subscription === undefined
      ? [...subscriptions].find(([, sub]) => sub.project === id)?.[0]
      : text(r.subscription, "subscription");
    const sub = token ? subscriptions.get(token) : undefined;
    if (token && sub?.project === id) {
      subscriptions.delete(token);
      sub.off();
    }
    return null;
  });

  query("repo", repoView);
  query("status", (repo) => git.status(repo));
  query("log", (repo, r) => git.log(repo, {
    limit: integer(r.limit, "limit", 200), skip: integer(r.skip, "skip", Number.MAX_SAFE_INTEGER, 0),
    ref: r.ref === undefined ? undefined : text(r.ref, "ref"),
  }));
  query("commit", (repo, r) => git.commit(repo, text(r.commit, "commit")));
  query("commitFiles", (repo, r) => git.commitFiles(repo, text(r.commit, "commit")));
  query("refs", (repo) => git.refs(repo));
  query("worktrees", (repo) => git.worktrees(repo));
  query("stashes", (repo) => git.stashes(repo));
  query("numstat", (repo, r) => git.numstat(repo, { staged: boolean(r.staged, "staged") }));
  query("diff", (repo, r) => git.diff(repo, text(r.path, "path"), {
    staged: boolean(r.staged, "staged"), commit: r.commit === undefined ? undefined : text(r.commit, "commit"),
  }));
  query("update", (repo, r) => writer.update(repo, text(r.branch, "branch")), true);
  handle("git.pushPreview", async (r) => {
    const current = generation;
    const target = await project(text(r.project, "project"));
    const repo = await git.repo(await realRoot(target.path));
    const plan = await writer.pushPlan(repo, text(r.branch, "branch"));
    if (disposed || current !== generation) return { status: "cancelled" };
    return pushes.preview(target, repo.root, plan);
  }, true);
  handle("git.pushCancel", (r) => {
    pushes.cancel(text(r.requestId, "requestId"));
    return null;
  });
  query("push", (repo, r) => {
    const force = boolean(r.force, "force") ?? false;
    const plan = pushes.take(text(r.requestId, "requestId"), text(r.project, "project"), repo.root, text(r.branch, "branch"));
    if (!plan) return { status: "stale" };
    return writer.push(repo, plan, force);
  }, true);

  return { stat: async (id: string, paths: string[]) => access.stat(await realRoot((await project(id)).path), paths) };
}
