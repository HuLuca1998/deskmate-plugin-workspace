import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { stat as fsStat, lstat, open, opendir } from "node:fs/promises";
import path from "node:path";
import { ApiError, ERRORS } from "./errors.ts";
import { fileError, resolveInside } from "./paths.ts";

/** 目录项的磁盘类型，不跟随目录项中的符号链接。 */
export type EntryKind = "file" | "dir" | "symlink" | "other";
/** 单层目录条目；普通文件才附带大小和时间。 */
export interface Entry {
  name: string;
  kind: EntryKind;
  size?: number;
  mtimeMs?: number;
}
function kind(s: Stats): EntryKind {
  return s.isSymbolicLink()
    ? "symlink"
    : s.isDirectory()
      ? "dir"
      : s.isFile()
        ? "file"
        : "other";
}
function capped(
  value: number | undefined,
  fallback: number,
  max: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1)
    throw new ApiError(ERRORS.invalid, { field });
  return Math.min(value, max);
}
/** 流式列出一层目录，截断后稳定排序。 */
export async function list(
  rootReal: string,
  rel: string,
  opts?: { limit?: number },
): Promise<{ entries: Entry[]; truncated: boolean }> {
  const limit = capped(opts?.limit, 5000, 20000, "limit");
  const target = await resolveInside(rootReal, rel);
  try {
    if (!(await fsStat(target)).isDirectory())
      throw new ApiError(ERRORS.workspaceNotFile, { path: rel });
    const entries: Entry[] = [];
    let truncated = false;
    for await (const entry of await opendir(target)) {
      if (entries.length === limit) {
        truncated = true;
        break;
      }
      const s = await lstat(path.join(target, entry.name));
      const k = kind(s);
      entries.push({
        name: entry.name,
        kind: k,
        ...(k === "file" ? { size: s.size, mtimeMs: s.mtimeMs } : {}),
      });
    }
    entries.sort(
      (a, b) =>
        (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    return { entries, truncated };
  } catch (error) {
    throw fileError(error, rel);
  }
}
/** 批量探测；只有不存在的路径以 missing 返回。 */
export async function stat(
  rootReal: string,
  rels: readonly string[],
): Promise<
  Array<
    { path: string } & (
      | { missing: true }
      | { kind: EntryKind; size: number; mtimeMs: number }
    )
  >
> {
  if (rels.length > 200) throw new ApiError(ERRORS.invalid, { field: "paths" });
  return Promise.all(
    rels.map(async (rel) => {
      try {
        const s = await fsStat(await resolveInside(rootReal, rel));
        return { path: rel, kind: kind(s), size: s.size, mtimeMs: s.mtimeMs };
      } catch (error) {
        const failure = fileError(error, rel);
        if (failure.def === ERRORS.workspaceNotFound)
          return { path: rel, missing: true as const };
        throw failure;
      }
    }),
  );
}
/** 非阻塞打开后检查类型，限量读取并支持中止。 */
export async function read(
  rootReal: string,
  rel: string,
  opts?: { maxBytes?: number; signal?: AbortSignal },
): Promise<{
  path: string;
  size: number;
  mtimeMs: number;
  bytes: Buffer;
  truncated: boolean;
  binary: boolean;
}> {
  const maxBytes = capped(
    opts?.maxBytes,
    2 * 1024 ** 2,
    8 * 1024 ** 2,
    "maxBytes",
  );
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const target = await resolveInside(rootReal, rel);
  try {
    const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    const abort = () => {
      void file.close().catch(() => {
        /* finally 再等关闭，取消本身优先。 */
      });
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const s = await file.stat();
      if (!s.isFile())
        throw new ApiError(ERRORS.workspaceNotFile, { path: rel });
      const bytes = Buffer.alloc(Math.min(s.size, maxBytes));
      let length = 0;
      while (length < bytes.length) {
        signal?.throwIfAborted();
        const chunk = await file.read(
          bytes,
          length,
          bytes.length - length,
          length,
        );
        if (chunk.bytesRead === 0) break;
        length += chunk.bytesRead;
      }
      signal?.throwIfAborted();
      const result = bytes.subarray(0, length);
      return {
        path: rel,
        size: s.size,
        mtimeMs: s.mtimeMs,
        bytes: result,
        truncated: s.size > maxBytes,
        binary: result.subarray(0, 8000).includes(0),
      };
    } finally {
      signal?.removeEventListener("abort", abort);
      await file.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw fileError(error, rel);
  }
}
