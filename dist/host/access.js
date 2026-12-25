import { constants } from "node:fs";
import { stat as fsStat, lstat, open, opendir } from "node:fs/promises";
import path from "node:path";
import { ApiError, ERRORS } from "./errors.js";
import { fileError, resolveInside } from "./paths.js";
function kind(s) {
    return s.isSymbolicLink()
        ? "symlink"
        : s.isDirectory()
            ? "dir"
            : s.isFile()
                ? "file"
                : "other";
}
function capped(value, fallback, max, field) {
    if (value === undefined)
        return fallback;
    if (!Number.isInteger(value) || value < 1)
        throw new ApiError(ERRORS.invalid, { field });
    return Math.min(value, max);
}
/** 一批同时 lstat 多少个条目 */
const STAT_BATCH = 32;
/**
 * 流式列出一层目录，截断后稳定排序。
 * 目录和链接看 opendir 给的类型就够，只有普通文件要大小和时间（类型不明的也要问一次）：分批同时 lstat。
 * 列的途中条目被删了（正在构建、装依赖、agent 在写临时文件）就跳过它，不让整层报「找不到」。
 */
export async function list(rootReal, rel, opts) {
    const limit = capped(opts?.limit, 5000, 20000, "limit");
    const statEntry = opts?.lstat ?? lstat;
    const target = await resolveInside(rootReal, rel);
    try {
        if (!(await fsStat(target)).isDirectory())
            throw new ApiError(ERRORS.workspaceNotFile, { path: rel });
        const found = [];
        let truncated = false;
        for await (const entry of await opendir(target)) {
            if (found.length === limit) {
                truncated = true;
                break;
            }
            found.push(entry);
        }
        const describe = async (entry) => {
            if (entry.isDirectory())
                return { name: entry.name, kind: "dir" };
            if (entry.isSymbolicLink())
                return { name: entry.name, kind: "symlink" };
            let s;
            try {
                s = await statEntry(path.join(target, entry.name));
            }
            catch (error) {
                if (error?.code === "ENOENT")
                    return undefined;
                throw error;
            }
            const k = kind(s);
            return {
                name: entry.name,
                kind: k,
                ...(k === "file" ? { size: s.size, mtimeMs: s.mtimeMs } : {}),
            };
        };
        const entries = [];
        for (let i = 0; i < found.length; i += STAT_BATCH) {
            const batch = await Promise.all(found.slice(i, i + STAT_BATCH).map(describe));
            for (const entry of batch)
                if (entry)
                    entries.push(entry);
        }
        entries.sort((a, b) => (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return { entries, truncated };
    }
    catch (error) {
        throw fileError(error, rel);
    }
}
/** 批量探测；只有不存在的路径以 missing 返回。 */
export async function stat(rootReal, rels) {
    if (rels.length > 200)
        throw new ApiError(ERRORS.invalid, { field: "paths" });
    return Promise.all(rels.map(async (rel) => {
        try {
            const s = await fsStat(await resolveInside(rootReal, rel));
            return { path: rel, kind: kind(s), size: s.size, mtimeMs: s.mtimeMs };
        }
        catch (error) {
            const failure = fileError(error, rel);
            if (failure.def === ERRORS.workspaceNotFound)
                return { path: rel, missing: true };
            throw failure;
        }
    }));
}
/** 非阻塞打开后检查类型，限量读取并支持中止。 */
export async function read(rootReal, rel, opts) {
    const maxBytes = capped(opts?.maxBytes, 2 * 1024 ** 2, 8 * 1024 ** 2, "maxBytes");
    const signal = opts?.signal;
    signal?.throwIfAborted();
    const target = await resolveInside(rootReal, rel);
    try {
        // 路径已经解析成真实路径；解析之后最后一段被换成链接的，不跟过去（content.ts 同）
        const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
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
                const chunk = await file.read(bytes, length, bytes.length - length, length);
                if (chunk.bytesRead === 0)
                    break;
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
        }
        finally {
            signal?.removeEventListener("abort", abort);
            await file.close();
        }
    }
    catch (error) {
        signal?.throwIfAborted();
        throw fileError(error, rel);
    }
}
