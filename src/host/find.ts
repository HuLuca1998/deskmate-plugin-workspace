import { opendir } from "node:fs/promises";
import path from "node:path";
import { rankFiles } from "../core/find.ts";
import { ApiError, ERRORS } from "./errors.ts";
import { runGit, wholeRecords } from "./git-run.ts";

/**
 * 按名字在整个项目里找文件（文件树的筛选框用）。
 * 仓库里问 git 要文件清单（跟踪的 + 没跟踪也没被忽略的），忽略规则照 git 自己的算——嵌套的 .gitignore、全局忽略都对；
 * 不是仓库就一层一层走目录，有数量和深度上限。只回项目里的相对路径，不读文件内容。
 */

/** 一次最多回多少个 */
export const FIND_LIMIT = 200;
/** 不是仓库时最多看多少个条目、走多深 */
const WALK_MAX_ENTRIES = 50_000;
const WALK_MAX_DEPTH = 16;
/** 不是仓库时没有忽略规则可查：这两个目录不进去 */
const WALK_SKIP = new Set([".git", "node_modules"]);

export interface FindResult {
  paths: string[];
  /** 一共匹配多少个 */
  total: number;
  /** 文件清单没列全（太多、走到上限了）：没找到不等于没有 */
  partial: boolean;
}

async function listWithGit(root: string, includeIgnored: boolean, git: string | undefined, signal: AbortSignal | undefined): Promise<{ paths: string[]; partial: boolean }> {
  const out = await runGit(
    "query",
    ["ls-files", "-z", "--cached", "--others", ...(includeIgnored ? [] : ["--exclude-standard"])],
    { cwd: root, ...(git ? { git } : {}), ...(signal ? { signal } : {}) },
  );
  return { paths: wholeRecords(out, 0).toString().split("\0"), partial: out.truncated };
}

async function listByWalking(root: string, signal: AbortSignal | undefined): Promise<{ paths: string[]; partial: boolean }> {
  const paths: string[] = [];
  let seen = 0;
  let partial = false;
  let level: string[] = [""];
  for (let depth = 0; level.length > 0; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      signal?.throwIfAborted();
      let dir: Awaited<ReturnType<typeof opendir>>;
      try {
        dir = await opendir(path.join(root, rel));
      } catch {
        // 读不了的目录跳过
        continue;
      }
      for await (const entry of dir) {
        if (++seen > WALK_MAX_ENTRIES) { partial = true; break; }
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (WALK_SKIP.has(entry.name)) continue;
          if (depth + 1 >= WALK_MAX_DEPTH) partial = true;
          else next.push(child);
        } else paths.push(child);
      }
      if (seen > WALK_MAX_ENTRIES) return { paths, partial: true };
    }
    level = next;
  }
  return { paths, partial };
}

export async function findFiles(
  rootReal: string,
  o: { query: string; includeIgnored?: boolean | undefined; includeHidden?: boolean | undefined; limit?: number | undefined },
  run: { git?: string; signal?: AbortSignal } = {},
): Promise<FindResult> {
  const query = o.query.trim();
  if (!query || query.length > 200) throw new ApiError(ERRORS.invalid, { field: "query" });
  let listed: { paths: string[]; partial: boolean };
  try {
    listed = await listWithGit(rootReal, o.includeIgnored === true, run.git, run.signal);
  } catch (error) {
    // 不是仓库、没装 git：走目录。调用方走了（中止）照常抛
    if (!(error instanceof ApiError) || error.def !== ERRORS.gitFailed) throw error;
    listed = await listByWalking(rootReal, run.signal);
  }
  const ranked = rankFiles(listed.paths, query, { limit: Math.min(o.limit ?? FIND_LIMIT, FIND_LIMIT), includeHidden: o.includeHidden !== false });
  return { ...ranked, partial: listed.partial };
}
