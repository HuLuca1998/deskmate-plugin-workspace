import { realpath } from "node:fs/promises";
import path from "node:path";
import { ApiError, ERRORS } from "./errors.ts";

/** 校验项目相对路径，也供已删除文件的 diff 使用。 */
export function relativePath(rel: string): string {
  if (
    typeof rel !== "string" ||
    rel.length > 4096 ||
    rel.includes("\0") ||
    path.isAbsolute(rel)
  ) {
    throw new ApiError(ERRORS.workspaceBadPath, { path: String(rel) });
  }
  const normalized = path.normalize(rel || ".");
  if (normalized.split(path.sep).includes("..")) {
    throw new ApiError(ERRORS.workspaceBadPath, { path: rel });
  }
  return normalized;
}

/**
 * 文件系统失败统一转成错误码。不在、没权限、路径本身不成立（链接成环、名字太长）各有各的说法，
 * 别的才算「出错了」——主人看到「请稍后重试」时，重试得是有用的。
 */
export function fileError(error: unknown, rel: string): ApiError {
  if (error instanceof ApiError) return error;
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return new ApiError(
    code === "ENOENT" || code === "ENOTDIR"
      ? ERRORS.workspaceNotFound
      : code === "EACCES" || code === "EPERM"
        ? ERRORS.workspaceDenied
        : code === "ELOOP" || code === "ENAMETOOLONG"
          ? ERRORS.workspaceBadPath
          : ERRORS.internal,
    { path: rel },
  );
}

/** 项目根只解析一次，由调用方缓存。 */
export async function realRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch (error) {
    throw fileError(error, root);
  }
}

/** 真实路径必须仍在项目根内，阻止链接越界。 */
export async function resolveInside(
  rootReal: string,
  rel: string,
): Promise<string> {
  const normalized = relativePath(rel);
  let resolved: string;
  try {
    resolved = await realpath(path.join(rootReal, normalized));
  } catch (error) {
    throw fileError(error, rel);
  }
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  if (resolved !== rootReal && !resolved.startsWith(prefix)) {
    throw new ApiError(ERRORS.workspaceBadPath, { path: rel });
  }
  return resolved;
}
