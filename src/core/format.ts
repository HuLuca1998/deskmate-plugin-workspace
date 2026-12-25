/** 通用格式化、数量胶囊与路径小工具（纯函数，无 DOM 依赖）。 */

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

export interface FormatCountOptions {
  /** 展示上限：超出时写 "<cap>+"；默认 999（目录角标可传 99） */
  cap?: number;
  /** 筛选前的真实总数：传入时按 "M / N" 输出 */
  total?: number;
  /** 仅加载了部分条数（如提交历史未到底）：输出 "最近 N 条" */
  partial?: boolean;
}

/**
 * 全插件统一的数量格式化：
 * - 普通分组真实计数：超出上限（默认 999）写 "999+"，目录改动角标传 cap: 99 写 "99+"；
 * - 筛选中：传入 total 输出 "M / N"；
 * - 分页未加载完的提交列表：partial: true 输出 "最近 N 条"，不冒充总数。
 */
export function formatCount(count: number, opts?: FormatCountOptions): string {
  const cap = opts?.cap !== undefined && opts.cap > 0 ? Math.floor(opts.cap) : 999;
  const clamp = (raw: number): string => {
    const n = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    return n > cap ? `${cap}+` : String(n);
  };
  const primary = clamp(count);
  if (opts?.total !== undefined) {
    return `${primary} / ${clamp(opts.total)}`;
  }
  if (opts?.partial) {
    return `最近 ${primary} 条`;
  }
  return primary;
}

/**
 * 把文件名拆成「可缩略前半段 + 固定后缀/尾部」，供 CSS 实现响应式中间截断：
 * 窄列下 "very-long-service-controller.test.ts" 截成 "very-long-ser….test.ts"，保留扩展名可辨识。
 */
export function splitFileNameForEllipsis(name: string): { head: string; tail: string } {
  if (name.length <= 12) return { head: name, tail: "" };
  // 优先保留完整复合后缀（如 .test.ts / .d.ts / .module.css），长度上限 10
  const tailMatch = /(\.[a-z0-9]{1,6}){1,2}$/i.exec(name);
  if (tailMatch && tailMatch[0].length <= 10 && name.length - tailMatch[0].length >= 6) {
    const tail = tailMatch[0];
    return { head: name.slice(0, name.length - tail.length), tail };
  }
  // 无扩展名但很长时保留最后 4 个字符
  return { head: name.slice(0, name.length - 4), tail: name.slice(-4) };
}

/**
 * 把完整相对路径拆成「可缩略前半段 + 固定后缀/文件名」供 CSS 实现路径中间截断：
 * - 带目录的路径优先缩略目录中段、保留 `/文件名`（文件名本身过长时保留后缀）；
 * - 无目录的根文件复用 splitFileNameForEllipsis。
 */
export function splitPathForMiddleEllipsis(rawPath: string): { head: string; tail: string } {
  const clean = normalizeRelPath(rawPath);
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return splitFileNameForEllipsis(clean);
  const dir = clean.slice(0, slash);
  const file = clean.slice(slash + 1);
  if (file.length <= 24) {
    return { head: dir, tail: `/${file}` };
  }
  const fn = splitFileNameForEllipsis(file);
  return { head: `${dir}/${fn.head}`, tail: fn.tail };
}

export interface RenameDisplayParts {
  /** 同目录改名时的公共目录前缀（不含尾部 `/`）；跨目录为空串 */
  prefix: string;
  oldPart: string;
  newPart: string;
  full: string;
}

/** 格式化改名文件为「旧 → 新」结构；同目录时提取公共目录前缀减少重复。 */
export function formatRenamePaths(origPath: string, path: string): RenameDisplayParts {
  const oldClean = normalizeRelPath(origPath);
  const newClean = normalizeRelPath(path);
  const full = `${oldClean} → ${newClean}`;
  const oldDir = parentDir(oldClean);
  const newDir = parentDir(newClean);
  if (oldDir && oldDir === newDir) {
    return { prefix: oldDir, oldPart: baseName(oldClean), newPart: baseName(newClean), full };
  }
  return { prefix: "", oldPart: oldClean, newPart: newClean, full };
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

/** 人性化字节数。四舍五入后到了 1024 的进一级单位（1048575 不写成「1024.0 KB」）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units: [string, number][] = [["KB", 1], ["MB", 2], ["GB", 2]];
  let value = bytes / 1024;
  let u = 0;
  while (u < units.length - 1 && Number(value.toFixed(units[u]![1])) >= 1024) { value /= 1024; u++; }
  return `${value.toFixed(units[u]![1])} ${units[u]![0]}`;
}

/** Unix 秒 → 紧凑中文相对时间。时间不是个数（坏数据）回空串，不写「NaN 年前」。 */
export function formatRelativeTime(unixSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!Number.isFinite(unixSec) || !Number.isFinite(nowSec)) return "";
  const diff = Math.max(0, nowSec - unixSec);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  // 360～364 天按 30 天一个月算是「12 个月前」：封顶 11
  if (diff < 86400 * 365) return `${Math.min(11, Math.floor(diff / (86400 * 30)))} 个月前`;
  return `${Math.floor(diff / (86400 * 365))} 年前`;
}

export function shortOid(oid: string | undefined): string {
  return oid ? oid.slice(0, 7) : "";
}

const ERR_BY_CODE: Record<number, string> = {
  40001: "请求格式异常，请稍后重试。",
  40005: "文件路径无效或超出了当前项目目录。",
  40301: "没有权限读取这个文件或目录。",
  40404: "这个对话的项目已经不在项目列表里了，可能被移走或删掉。",
  40408: "找不到指定的文件或目录。",
  41300: "文件体积超出预览上限。",
  42204: "目标不是普通文件，无法读取内容。",
  42205: "当前项目不在 Git 仓库中。",
  50211: "Git 命令执行失败，请检查仓库状态后重试。",
  50401: "Git 没有在限定时间内完成（仓库很大，或者网络、凭据卡住了），请稍后重试。",
};

const ERR_BY_KEY: Record<string, string> = {
  "err.request.badJson": ERR_BY_CODE[40001]!,
  "err.workspace.badPath": ERR_BY_CODE[40005]!,
  "err.workspace.denied": ERR_BY_CODE[40301]!,
  "err.chat.projectNotFound": ERR_BY_CODE[40404]!,
  "err.workspace.notFound": ERR_BY_CODE[40408]!,
  "err.request.tooLarge": ERR_BY_CODE[41300]!,
  "err.workspace.notFile": ERR_BY_CODE[42204]!,
  "err.git.notRepo": ERR_BY_CODE[42205]!,
  "err.git.failed": ERR_BY_CODE[50211]!,
  "err.git.timeout": ERR_BY_CODE[50401]!,
};

/** 将宿主 API 错误码或词条键映射为可读中文句子，绝不向用户暴露 err.xxx 键名。 */
export function formatApiError(err: unknown, fallback = "操作失败，请稍后重试。"): string {
  if (err && typeof err === "object") {
    const e = err as { code?: unknown; message?: unknown; params?: Record<string, unknown> };
    const code = typeof e.code === "number" ? e.code : undefined;
    const msg = typeof e.message === "string" ? e.message.trim() : "";
    const mapped = (code !== undefined ? ERR_BY_CODE[code] : undefined) ?? (msg ? ERR_BY_KEY[msg] : undefined);
    if (mapped) {
      const detail = typeof e.params?.detail === "string" ? e.params.detail.trim() : "";
      return detail && (code === 50211 || msg === "err.git.failed") ? `${mapped}（${detail}）` : mapped;
    }
    if (msg && !/^err\.[a-z0-9_.-]+$/i.test(msg)) return msg;
  }
  return fallback;
}
