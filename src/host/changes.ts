import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceChangeResult } from "../sdk/deskmate.ts";
import { ApiError, ERRORS } from "./errors.ts";
import type { GitReader, RepoInfo } from "./git.ts";
import { relativePath } from "./paths.ts";

/**
 * 「项目有没有变」的便宜检查。插件接口 3.0 没有常驻进程，也就没有常驻的 fs.watch：
 * 页面看得见时每 1.5 秒调一次 workspace.changes，这里只 stat 少数几样——
 * git 元数据（HEAD、index、引用目录）、页面报的目录（有没有增删改名）和文件（内容改没改）。
 * 工作区里原地改了哪个文件只有 git status 知道，它贵：按上次花了多久定隔多久再跑（小仓库每次都跑，大仓库最长一分钟一次）。
 * 上次看到的样子放在 token 里交给页面带回来，命令本身不留状态；进程里留的只是缓存（几个视图一起查时共用一次 status）。
 */

/** 一次最多盯多少个目录 + 文件 */
export const MAX_INTEREST = 1000;
/** 引用目录最多走多少个（分支很多、按 / 分层很深的仓库） */
const MAX_REF_DIRS = 2000;
/** status 里改动的文件最多 stat 多少个（已经改过的文件再改一次，status 本身看不出来） */
const MAX_STATUS_FILES = 300;
/** status 花了多少，就隔它的多少倍再跑：20 毫秒的每次都跑，1 秒的隔 30 秒 */
export const STATUS_FACTOR = 30;
export const STATUS_MAX_GAP_MS = 60_000;
/**
 * 盯着的文件、目录或 git 元数据变了，status 多半也变了，不等满上面的间隔。但也不能每次都跑：
 * 预览里开着一个一直在写的文件（日志、agent 正在生成的大文件）、展开着一个不停增删的目录时，
 * status 要 1 秒的仓库会变成每 1.5 秒跑一次，一直占着一个核。
 * 便宜的（不到 HURRY_FREE_MS）照旧马上跑；贵的隔它耗时的 HURRY_FACTOR 倍，欠着的那一次记在 token 里，到点补上。
 */
export const HURRY_FREE_MS = 500;
export const HURRY_FACTOR = 3;
/** 项目是不是仓库、.git 在哪：缓存这么久，免得每次都起一个 git rev-parse */
const REPO_TTL_MS = 30_000;

interface StatusMark {
  digest: string;
  /** 什么时候跑的 */
  at: number;
  /** 跑了多久 */
  ms: number;
}

interface Token {
  v: 1;
  project: string;
  /** 本工作树的：HEAD、index、HEAD 的 reflog */
  wt: string;
  /** 共用的：引用、packed-refs、工作树列表 */
  shared: string;
  status?: StatusMark;
  /** 该跑 status 而没到点、欠着一次 */
  owed?: true;
  /** "d:目录" / "f:文件" → 签名 */
  paths: Record<string, string>;
}

export const statusGap = (ms: number) => Math.min(STATUS_MAX_GAP_MS, ms * STATUS_FACTOR);
export const hurriedGap = (ms: number) => (ms < HURRY_FREE_MS ? 0 : Math.min(statusGap(ms), ms * HURRY_FACTOR));

const hash = (parts: readonly string[]) => createHash("sha1").update(parts.join("\n")).digest("base64url").slice(0, 16);

/** 一个路径的签名：修改时间、大小、inode（git 换文件是先写锁文件再改名，inode 会变）；不在是 "-" */
async function sig(file: string): Promise<string> {
  try {
    const s = await lstat(file);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return "-";
  }
}

/**
 * 引用目录：改一个松散引用是写锁文件再改名进来，所在目录的修改时间跟着变，所以只看目录不看文件。
 * 一层一层走，同一层的目录同时问（以前一个一个串着问，按 feat/<人>/<事> 分层的仓库每次轮询要等几千次往返）。
 */
async function refDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  let level = [root];
  while (level.length && out.length < MAX_REF_DIRS) {
    const seen = await Promise.all(
      level.slice(0, MAX_REF_DIRS - out.length).map(async (dir) => {
        const [mark, children] = await Promise.all([
          sig(dir),
          // 没有 refs（reftable 仓库）、读不了：签名里已经是 "-"
          readdir(dir, { withFileTypes: true }).then(
            (entries) => entries.filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)),
            () => [] as string[],
          ),
        ]);
        return { line: `${path.relative(root, dir)}=${mark}`, children };
      }),
    );
    level = [];
    for (const dir of seen) {
      out.push(dir.line);
      for (const child of dir.children) level.push(child);
    }
  }
  return out;
}

/** git 元数据的两份签名：本工作树的、共用的 */
export async function metaSigs(r: RepoInfo): Promise<{ wt: string; shared: string; headMissing: boolean }> {
  const wtFiles = ["HEAD", "index", "logs/HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"].map((f) => path.join(r.gitDir, f));
  const sharedFiles = [
    path.join(r.commonDir, "packed-refs"),
    path.join(r.commonDir, "worktrees"),
    path.join(r.commonDir, "reftable", "tables.list"),
    path.join(r.gitDir, "FETCH_HEAD"),
  ];
  const [wt, shared, refs] = await Promise.all([
    Promise.all(wtFiles.map(sig)),
    Promise.all(sharedFiles.map(sig)),
    refDirs(path.join(r.commonDir, "refs")),
  ]);
  return { wt: hash(wt), shared: hash([...shared, ...refs]), headMissing: wt[0] === "-" };
}

function readToken(raw: unknown, project: string): Token | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const t = raw as Record<string, unknown>;
  if (t.v !== 1 || t.project !== project || typeof t.wt !== "string" || typeof t.shared !== "string") return undefined;
  const paths = t.paths;
  if (!paths || typeof paths !== "object" || Array.isArray(paths)) return undefined;
  const entries = Object.entries(paths);
  if (entries.length > MAX_INTEREST * 2 || !entries.every(([, v]) => typeof v === "string")) return undefined;
  const s = t.status as Record<string, unknown> | undefined;
  const status =
    s && typeof s.digest === "string" && Number.isFinite(s.at) && Number.isFinite(s.ms)
      ? { digest: s.digest, at: s.at as number, ms: s.ms as number }
      : undefined;
  return {
    v: 1, project, wt: t.wt, shared: t.shared, ...(status ? { status } : {}), ...(t.owed === true ? { owed: true as const } : {}),
    paths: Object.fromEntries(entries) as Record<string, string>,
  };
}

function interest(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_INTEREST) throw new ApiError(ERRORS.invalid, { field });
  return value.map((v) => {
    if (typeof v !== "string") throw new ApiError(ERRORS.invalid, { field });
    // 只认项目里的相对路径（不许 ..、绝对路径）。lstat 不跟最后一段的链接；路径中间有指到项目外面的链接目录时
    // 会跟过去，拿到的只是那个路径在不在、大小和时间拼成的签名，而且只回给自己的页面
    relativePath(v);
    return v;
  });
}

export interface ChangeCheckerOptions {
  git: GitReader;
  now?: () => number;
  /** 量 status 花了多久的表（毫秒）；测试换成假的 */
  perf?: () => number;
}

export class ChangeChecker {
  private readonly o: ChangeCheckerOptions;
  private readonly repos = new Map<string, { at: number; repo: RepoInfo | null }>();
  /** 每个项目最近一次 status：几个视图一起查时共用；带着当时的元数据签名，元数据变了就不算数 */
  private readonly statuses = new Map<string, StatusMark & { wt: string; shared: string }>();
  private readonly running = new Map<string, Promise<StatusMark | undefined>>();

  constructor(o: ChangeCheckerOptions) {
    this.o = o;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private async repo(root: string): Promise<RepoInfo | null> {
    const hit = this.repos.get(root);
    if (hit && this.now() - hit.at < REPO_TTL_MS) return hit.repo;
    let repo: RepoInfo | null = null;
    try {
      repo = await this.o.git.repo(root);
    } catch {
      // 不是仓库、没装 git、查超时：只是没有 git 那一半，目录和文件照样看
    }
    this.repos.set(root, { at: this.now(), repo });
    return repo;
  }

  private runStatus(r: RepoInfo, meta: { wt: string; shared: string }, signal?: AbortSignal): Promise<StatusMark | undefined> {
    const going = this.running.get(r.root);
    if (going) return going;
    const job = (async () => {
      const perf = this.o.perf ?? (() => performance.now());
      const start = perf();
      try {
        const status = await (signal ? this.o.git.withSignal(signal) : this.o.git).status(r);
        const changed = status.files.filter((f) => f.kind !== "ignored").slice(0, MAX_STATUS_FILES);
        const sigs = await Promise.all(changed.map((f) => sig(path.join(r.root, f.path))));
        const mark = { digest: hash([JSON.stringify(status), ...sigs]), at: this.now(), ms: Math.round(perf() - start) };
        this.statuses.set(r.root, { ...mark, ...meta });
        return mark;
      } catch {
        // 查不了（index 锁着、超时）：这次不比，下次再说
        return undefined;
      }
    })().finally(() => this.running.delete(r.root));
    this.running.set(r.root, job);
    return job;
  }

  /** root 是项目的真实路径；raw 是页面带来的 { token, dirs, files } */
  async check(project: string, root: string, raw: Record<string, unknown>, signal?: AbortSignal): Promise<WorkspaceChangeResult & { resync?: true }> {
    const dirs = interest(raw.dirs, "dirs");
    const files = interest(raw.files, "files");
    if (dirs.length + files.length > MAX_INTEREST) throw new ApiError(ERRORS.invalid, { field: "dirs" });
    const prev = readToken(raw.token, project);
    const repo = await this.repo(root);
    const meta = repo ? await metaSigs(repo) : { wt: "", shared: "", headMissing: false };
    // .git 没了、换了：下次重新认仓库
    if (repo && meta.headMissing) this.repos.delete(root);
    const keys = [...dirs.map((d) => `d:${d}`), ...files.map((f) => `f:${f}`)];
    const sigs = await Promise.all(keys.map((k) => sig(path.join(root, relativePath(k.slice(2))))));
    const paths = Object.fromEntries(keys.map((k, i) => [k, sigs[i] as string]));

    // 盯着的目录、文件变了：git status 多半也变了，不等它的间隔
    const touched = Boolean(prev && keys.some((k) => prev.paths[k] !== undefined && prev.paths[k] !== paths[k]));
    let status: StatusMark | undefined;
    let owed = false;
    if (repo) {
      const now = this.now();
      const memo = this.statuses.get(root);
      const before = prev?.status;
      const metaSame = (m: { wt: string; shared: string }) => m.wt === meta.wt && m.shared === meta.shared;
      // 盯着的东西变了、元数据变了、上次欠着一次：都是「该重查了」
      const hurry = touched || Boolean(prev && !metaSame(prev)) || prev?.owed === true;
      // 时钟往回拨了（差值是负的）当成到点，不然要等时钟追上来才会再跑
      const memoAge = memo ? now - memo.at : -1;
      if (memo && metaSame(memo) && memoAge >= 0 && memoAge < statusGap(memo.ms) && (!before || memo.at > before.at || (!hurry && memo.at === before.at)))
        status = memo;
      else if (!before || !prev) status = await this.runStatus(repo, meta, signal);
      else {
        const age = now - before.at;
        if (age < 0 || age >= statusGap(before.ms) || (hurry && age >= hurriedGap(before.ms)))
          status = (await this.runStatus(repo, meta, signal)) ?? before;
        else {
          status = before;
          owed = hurry;
        }
      }
    }
    const token: Token = {
      v: 1, project, wt: meta.wt, shared: meta.shared,
      ...(status ? { status: { digest: status.digest, at: status.at, ms: status.ms } } : {}), ...(owed ? { owed: true as const } : {}), paths,
    };
    if (!prev) return { token, changed: null, ...(raw.token ? { resync: true as const } : {}) };

    const invalidatedDirs: string[] = [];
    const invalidatedFiles: string[] = [];
    for (const k of keys) {
      const was = prev.paths[k];
      if (was === undefined || was === paths[k]) continue;
      (k.startsWith("d:") ? invalidatedDirs : invalidatedFiles).push(k.slice(2));
    }
    const worktree = prev.wt !== meta.wt || Boolean(prev.status && status && prev.status.digest !== status.digest);
    const shared = prev.shared !== meta.shared;
    if (!worktree && !shared && !invalidatedDirs.length && !invalidatedFiles.length) return { token, changed: null };
    return { token, changed: { invalidatedDirs, invalidatedFiles, git: { worktree, shared } } };
  }
}
