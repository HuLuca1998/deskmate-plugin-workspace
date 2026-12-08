/** 通用格式化与路径小工具（纯函数，无 DOM 依赖）。 */

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif"]);

/** 返回小写扩展名（含点），无扩展名返回空串。 */
export function fileExt(filePath: string): string {
  const name = baseName(filePath);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}

/** 仅位图图片走 contentUrl 的 <img> 预览；HTML/SVG 按安全规范走源码预览。 */
export function isPreviewImage(filePath: string): boolean {
  return IMAGE_EXTS.has(fileExt(filePath));
}

export function normalizeRelPath(p: string): string {
  return p.replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
}

export function parentDir(relPath: string): string {
  const clean = normalizeRelPath(relPath);
  const idx = clean.lastIndexOf("/");
  return idx < 0 ? "" : clean.slice(0, idx);
}

export function baseName(relPath: string): string {
  const clean = normalizeRelPath(relPath);
  const idx = clean.lastIndexOf("/");
  return idx < 0 ? clean : clean.slice(idx + 1);
}

export interface BreadcrumbSegment {
  name: string;
  /** 本段代表的完整相对路径 */
  path: string;
  /** 本段所在父目录路径（用于展开同级列表） */
  parentDir: string;
  isLast: boolean;
}

/** 把项目内相对路径拆成可点击的面包屑段列表。 */
export function buildBreadcrumbs(relPath: string): BreadcrumbSegment[] {
  const clean = normalizeRelPath(relPath);
  if (!clean) return [];
  const parts = clean.split("/");
  const out: BreadcrumbSegment[] = [];
  let acc = "";
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i] ?? "";
    const parent = acc;
    acc = acc ? `${acc}/${name}` : name;
    out.push({
      name,
      path: acc,
      parentDir: parent,
      isLast: i === parts.length - 1,
    });
  }
  return out;
}

/** 人性化字节数。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Unix 秒 → 紧凑中文相对时间。 */
export function formatRelativeTime(unixSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  const diff = Math.max(0, nowSec - unixSec);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))} 个月前`;
  return `${Math.floor(diff / (86400 * 365))} 年前`;
}

export function shortOid(oid: string | undefined): string {
  return oid ? oid.slice(0, 7) : "";
}
