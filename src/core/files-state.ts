/**
 * 文件树与预览页共用的纯逻辑辅助计算（无 DOM 依赖，可独立单测）。
 */
import type { WorkspaceEntry } from "../sdk/deskmate.ts";
import { formatBytes, isPreviewImage } from "./format.ts";
import { computeLineStates, detectLanguage, type LanguageId } from "./highlight.ts";
import { exceedsRichPreviewLimit } from "./markdown.ts";
import type { FlatTreeRow } from "./tree.ts";

export const SIBLING_MENU_LIMIT = 120;

export type TreeItemIconKind =
  | "folder"
  | "folder-open"
  | "file-image"
  | "file-code"
  | "file";

export interface PreparedTextPreview {
  lines: string[];
  lineStates: Uint8Array;
  lang: LanguageId;
  gutterDigits: number;
  plainFallback: boolean;
  /** 行数超过 MAX_PREVIEW_LINES 时原本有多少行（lines 只留了前面那些）；没超就没有这个字段 */
  totalLines?: number;
}

/**
 * 预览最多画多少行。虚拟列表的总高度 = 行数 × 行高，浏览器单个元素的高度有上限（Chrome 约 3355 万像素），
 * 20px 行高到 167 万行就滚不到后面了，而且没有任何提示：超过的截掉并在横幅里说。
 */
export const MAX_PREVIEW_LINES = 1_500_000;

/**
 * 文本预览顶上的那条说明：是不是按别的编码解的、是不是没读全、是不是行数太多只画了一部分、为什么没高亮。
 * 几条都成立就都说（以前只说一条，文件没读全时主人不知道）；都没有回 null。
 */
export function textPreviewBanner(o: {
  truncated: boolean;
  size: number;
  plainFallback?: boolean;
  encoding?: "gb18030" | "unknown" | undefined;
  totalLines?: number | undefined;
}): string | null {
  const parts: string[] = [];
  if (o.encoding === "gb18030") parts.push("这个文件不是 UTF-8 编码，按 GB18030 显示。");
  else if (o.encoding === "unknown") parts.push("这个文件不是 UTF-8 编码，认不出是哪一种，下面可能有乱码。");
  if (o.truncated) parts.push(`文件较大（共 ${formatBytes(o.size)}），只显示了开头一段。`);
  if (o.totalLines !== undefined) parts.push(`行数太多（共 ${o.totalLines.toLocaleString("en-US")} 行），只显示前 ${MAX_PREVIEW_LINES.toLocaleString("en-US")} 行。`);
  if (o.plainFallback) parts.push("文件超过 2 MiB 或 5 万行，已关闭语法高亮。");
  return parts.length ? parts.join(" ") : null;
}

export interface FilteredSiblingList {
  items: WorkspaceEntry[];
  total: number;
  truncated: boolean;
}

/** 计算弹层的水平左坐标，保证不超出视口左右边界。 */
export function clampPopoverLeft(
  anchorLeft: number,
  viewportWidth: number,
  popoverWidth = 220,
  margin = 8,
): number {
  return Math.max(margin, Math.min(viewportWidth - popoverWidth - margin, anchorLeft));
}

/** 根据行类型、展开状态与路径推导应显示的图标类别。 */
export function classifyTreeItemIcon(
  row: Pick<FlatTreeRow, "kind" | "expanded" | "path">,
): TreeItemIconKind {
  if (row.kind === "dir") return row.expanded ? "folder-open" : "folder";
  if (isPreviewImage(row.path)) return "file-image";
  return detectLanguage(row.path) === "plain" ? "file" : "file-code";
}

/** 过滤面包屑同级菜单项（隐藏 .git 目录并按上限截断）。 */
export function filterSiblingEntries(
  entries: readonly WorkspaceEntry[],
  limit = SIBLING_MENU_LIMIT,
): FilteredSiblingList {
  const visible = entries.filter((e) => !(e.name === ".git" && e.kind === "dir"));
  return {
    items: visible.slice(0, limit),
    total: visible.length,
    truncated: visible.length > limit,
  };
}

export const CSV_MAX_ROWS = 1000;

export interface ParsedCsv {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

/** 轻量 RFC-4180 CSV/TSV 解析（按需只保留前 maxRows 条数据行）。 */
export function parseCsv(input: string, delimiter = ",", maxRows = CSV_MAX_ROWS): ParsedCsv {
  // 开头的 BOM 不是第一个表头的一部分（Excel 存的 CSV 都带）
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let total = 0;
  const pushRow = () => {
    row.push(cell);
    cell = "";
    if (row.length === 1 && row[0] === "" && records.length > 0) { row = []; return; }
    total++;
    if (records.length <= maxRows) records.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (inQuotes) {
      if (ch === "\"" && text[i + 1] === "\"") { cell += "\""; i++; }
      else if (ch === "\"") inQuotes = false;
      else cell += ch;
    } else if (ch === "\"" && cell === "") {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell); cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      pushRow();
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) pushRow();
  const headers = records[0] ?? [];
  const dataTotal = Math.max(0, total - 1);
  return { headers, rows: records.slice(1, maxRows + 1), totalRows: dataTotal, truncated: dataTotal > maxRows };
}

/** 表格最多画多少列、一格最多显示多少字：导出的宽表 500 列 × 1000 行就是 50 万个单元格，一格里也可能塞 1 MB */
export const CSV_MAX_COLS = 200;
export const CSV_MAX_CELL_CHARS = 400;

export interface CsvTablePlan {
  headers: string[];
  rows: string[][];
  /** 文件里最宽的一行有多少列（headers 可能只是前 CSV_MAX_COLS 列） */
  totalCols: number;
}

/**
 * 把解析出来的 CSV 排成一张列数整齐的表。列数取表头和数据行里最宽的（以前只取表头：没有表头的文件、表头少写一列、
 * 行尾多一个逗号时，多出来的数据悄悄不见了），缺的表头补成「列 N」；超过 CSV_MAX_COLS 的只留前面那些。
 */
export function planCsvTable(parsed: Pick<ParsedCsv, "headers" | "rows">, maxCols = CSV_MAX_COLS): CsvTablePlan {
  let totalCols = parsed.headers.length;
  for (const row of parsed.rows) if (row.length > totalCols) totalCols = row.length;
  const cols = Math.min(totalCols, maxCols);
  const headers: string[] = [];
  for (let c = 0; c < cols; c++) headers.push(parsed.headers[c] || `列 ${c + 1}`);
  const rows = parsed.rows.map((row) => {
    const out: string[] = [];
    for (let c = 0; c < cols; c++) out.push(row[c] ?? "");
    return out;
  });
  return { headers, rows, totalCols };
}

/** 一格里显示的字：太长的截断（full 给悬停提示用，也有上限） */
export function clipCsvCell(text: string, max = CSV_MAX_CELL_CHARS): { shown: string; full?: string } {
  if (text.length <= max) return { shown: text };
  return { shown: `${text.slice(0, max)}…`, full: text.length > max * 10 ? `${text.slice(0, max * 10)}…` : text };
}

/**
 * 猜分隔符：.tsv 是制表符；.csv 看第一行（引号外面）——一个逗号都没有、却有分号或制表符的，按那个切
 * （欧洲区 Excel 导出的是分号，以前整行挤在一列）。
 */
export function sniffCsvDelimiter(text: string, ext: string): string {
  if (ext === ".tsv") return "\t";
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (let i = 0; i < text.length && i < 8192; i++) {
    const ch = text[i] as string;
    if (ch === "\"") inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "\n" || ch === "\r")) break;
    else if (!inQuotes && ch in counts) counts[ch] = (counts[ch] ?? 0) + 1;
  }
  if ((counts[","] ?? 0) > 0) return ",";
  const semi = counts[";"] ?? 0;
  const tab = counts["\t"] ?? 0;
  return semi === 0 && tab === 0 ? "," : semi >= tab ? ";" : "\t";
}

/**
 * 同时最多跑 max 个：别的排着。Markdown 里一份带上百张截图的文档，以前每张图一画出来就各发一次读取，
 * 同时上百个调用、上百份 base64。
 */
export function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  const next = () => {
    if (running >= max) return;
    const start = waiting.shift();
    if (start) start();
  };
  return <T>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        running++;
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => { running--; next(); });
      });
      next();
    });
}

/** 统一文本换行符并预扫描跨行块注释状态与行号位数；超 2 MiB 或 5 万行退回虚拟纯文本。 */
export function prepareTextPreview(
  relPath: string,
  text: string,
  sizeBytes?: number,
): PreparedTextPreview {
  let lines = text.replace(/\r\n/g, "\n").split("\n");
  const totalLines = lines.length > MAX_PREVIEW_LINES ? lines.length : undefined;
  if (totalLines !== undefined) lines = lines.slice(0, MAX_PREVIEW_LINES);
  const plainFallback = exceedsRichPreviewLimit(totalLines ?? lines.length, sizeBytes);
  const lang: LanguageId = plainFallback ? "plain" : detectLanguage(relPath);
  const lineStates = plainFallback ? new Uint8Array(lines.length) : computeLineStates(lines, lang);
  const gutterDigits = String(Math.max(1, lines.length)).length;
  return { lines, lineStates, lang, gutterDigits, plainFallback, ...(totalLines !== undefined ? { totalLines } : {}) };
}
