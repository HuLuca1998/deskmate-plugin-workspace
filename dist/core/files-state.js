import { isPreviewImage } from "./format.js";
import { computeLineStates, detectLanguage } from "./highlight.js";
import { exceedsRichPreviewLimit } from "./markdown.js";
export const TREE_MIN_WIDTH = 180;
export const TREE_MAX_WIDTH = 360;
export const TREE_DEFAULT_WIDTH = 240;
export const SIBLING_MENU_LIMIT = 120;
export const PROJECT_UI_STATE_KEY = "workspaceUiState";
/** 校验 ctx.data 读出的按项目 UI 记忆（硬规矩 4：存盘数据当 unknown 逐项检查）。 */
export function readProjectUiState(raw, projectId) {
    if (!raw || typeof raw !== "object")
        return {};
    const entry = raw[projectId];
    if (!entry || typeof entry !== "object")
        return {};
    const o = entry;
    const out = {};
    if (typeof o.treeWidth === "number" && Number.isFinite(o.treeWidth)) {
        out.treeWidth = clampTreeWidth(o.treeWidth, 0);
    }
    if (typeof o.treeOpen === "boolean")
        out.treeOpen = o.treeOpen;
    if (Array.isArray(o.expanded)) {
        out.expanded = o.expanded.filter((x) => typeof x === "string" && x.length > 0).slice(0, 200);
    }
    if (typeof o.lastFile === "string" && o.lastFile.length > 0)
        out.lastFile = o.lastFile;
    return out;
}
export function mergeProjectUiState(raw, projectId, patch) {
    const base = {};
    if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
            if (v && typeof v === "object")
                base[k] = readProjectUiState({ [k]: v }, k);
        }
    }
    base[projectId] = { ...base[projectId], ...patch };
    return base;
}
/** 根据拖拽水平偏移（树在右侧，向左拖变宽）裁剪文件树面板宽度至 [180, 360]。 */
export function clampTreeWidth(startWidth, deltaX) {
    return Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, startWidth + deltaX));
}
/** 计算面包屑同级弹层的水平左坐标，保证不超出视口左右边界。 */
export function clampPopoverLeft(anchorLeft, viewportWidth, popoverWidth = 240, margin = 8) {
    return Math.max(margin, Math.min(viewportWidth - popoverWidth, anchorLeft));
}
/** 根据行类型、展开状态与路径推导应显示的图标类别。 */
export function classifyTreeItemIcon(row) {
    if (row.kind === "dir")
        return row.expanded ? "folder-open" : "folder";
    if (isPreviewImage(row.path))
        return "file-image";
    return detectLanguage(row.path) === "plain" ? "file" : "file-code";
}
/** 首次进入项目时优先选 README，其次选第一个普通文件。 */
export function pickInitialFile(rows) {
    return (rows.find((r) => r.kind === "file" && /^readme/i.test(r.name)) ??
        rows.find((r) => r.kind === "file"));
}
/** 过滤面包屑同级菜单项（隐藏 .git 目录并按上限截断）。 */
export function filterSiblingEntries(entries, limit = SIBLING_MENU_LIMIT) {
    const visible = entries.filter((e) => !(e.name === ".git" && e.kind === "dir"));
    return {
        items: visible.slice(0, limit),
        total: visible.length,
        truncated: visible.length > limit,
    };
}
/** 构造图片预览 URL；刷新时自动按是否已有查询参数拼缓存破坏时间戳。 */
export function buildImageContentUrl(baseUrl, cacheBustTs) {
    if (!baseUrl || cacheBustTs === undefined)
        return baseUrl;
    const sep = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${sep}t=${cacheBustTs}`;
}
export const CSV_MAX_ROWS = 1000;
/** 轻量 RFC-4180 CSV/TSV 解析（按需只保留前 maxRows 条数据行）。 */
export function parseCsv(text, delimiter = ",", maxRows = CSV_MAX_ROWS) {
    const records = [];
    let row = [];
    let cell = "";
    let inQuotes = false;
    let total = 0;
    const pushRow = () => {
        row.push(cell);
        cell = "";
        if (row.length === 1 && row[0] === "" && records.length > 0) {
            row = [];
            return;
        }
        total++;
        if (records.length <= maxRows)
            records.push(row);
        row = [];
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i] ?? "";
        if (inQuotes) {
            if (ch === "\"" && text[i + 1] === "\"") {
                cell += "\"";
                i++;
            }
            else if (ch === "\"")
                inQuotes = false;
            else
                cell += ch;
        }
        else if (ch === "\"" && cell === "") {
            inQuotes = true;
        }
        else if (ch === delimiter) {
            row.push(cell);
            cell = "";
        }
        else if (ch === "\r" || ch === "\n") {
            if (ch === "\r" && text[i + 1] === "\n")
                i++;
            pushRow();
        }
        else {
            cell += ch;
        }
    }
    if (cell !== "" || row.length > 0)
        pushRow();
    const headers = records[0] ?? [];
    const dataTotal = Math.max(0, total - 1);
    return { headers, rows: records.slice(1, maxRows + 1), totalRows: dataTotal, truncated: dataTotal > maxRows };
}
/** 统一文本换行符并预扫描跨行块注释状态与行号位数；超 2 MiB 或 5 万行退回虚拟纯文本。 */
export function prepareTextPreview(relPath, text, sizeBytes) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const plainFallback = exceedsRichPreviewLimit(lines.length, sizeBytes);
    const lang = plainFallback ? "plain" : detectLanguage(relPath);
    const lineStates = plainFallback ? new Uint8Array(lines.length) : computeLineStates(lines, lang);
    const gutterDigits = String(Math.max(1, lines.length)).length;
    return { lines, lineStates, lang, gutterDigits, plainFallback };
}
