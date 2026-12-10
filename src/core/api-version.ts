/**
 * 宿主插件接口版本号解析与能力判断（纯函数，无 DOM 依赖）。
 * 清单声明 engines.deskmate: "^1.9"，页面按 ctx.api.version 判断是否启用 1.10 的分支历史与提交级 Diff。
 */

export interface ApiVersionSource {
  api?: {
    version?: string;
    granted?: {
      workspace?: { files?: boolean; git?: boolean; gitWrite?: boolean };
    };
  } | undefined;
  apiVersion?: string | undefined;
}

/** 解析语义化版本号主/次/修订号；允许缺省修订号、前缀 v 及预发布后缀，非法返回 null。 */
export function parseSemver(raw: string | undefined): readonly [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

/** 按数值逐段判断 version >= major.minor.patch，绝不按字符串字典序比较（避免 "1.10" < "1.9"）。 */
export function isApiAtLeast(
  version: string | undefined,
  major: number,
  minor: number,
  patch = 0,
): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const [a, b, c] = parsed;
  if (a !== major) return a > major;
  if (b !== minor) return b > minor;
  return c >= patch;
}

/** 优先读取 ctx.api.version，缺失时兜底 ctx.apiVersion。 */
export function readHostApiVersion(source: ApiVersionSource | string | undefined): string | undefined {
  if (typeof source === "string") return source;
  return source?.api?.version ?? source?.apiVersion;
}

/** 宿主是否已支持插件接口 1.10（git.log 的 ref、git.commitFiles、带 commit 的 git.diff）。 */
export function supportsGit110(source: ApiVersionSource | string | undefined): boolean {
  return isApiAtLeast(readHostApiVersion(source), 1, 10, 0);
}

/** 宿主是否达到 1.10 且已声明/授予 workspace.gitWrite 能力（不满足时菜单不展示写操作项）。 */
export function supportsGitWrite(source: ApiVersionSource | undefined): boolean {
  return supportsGit110(source) && source?.api?.granted?.workspace?.gitWrite === true;
}
