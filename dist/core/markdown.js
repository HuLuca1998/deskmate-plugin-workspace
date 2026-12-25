/** 零依赖 Markdown 解析器（纯 AST，无 DOM / innerHTML）。 */
import { fileExt, normalizeRelPath, parentDir } from "./format.js";
export const MD_MAX_BYTES = 2 * 1024 * 1024;
export const MD_MAX_LINES = 50_000;
/** 一串行内节点里的字（链接、强调套几层都取到底；图片取替代文字） */
export function inlineText(nodes) {
    let out = "";
    for (const n of nodes)
        out += "text" in n ? n.text : n.type === "image" ? n.alt : inlineText(n.children);
    return out;
}
/** 标题的锚点名（和 GitHub 一个算法：小写、去标点、空白变连字符）。counts 记着这篇文档里用过的：重名的后面加 -1、-2 */
export function headingAnchor(nodes, counts) {
    const slug = inlineText(nodes).trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");
    if (!slug)
        return "";
    const seen = counts.get(slug) ?? 0;
    counts.set(slug, seen + 1);
    return seen === 0 ? slug : `${slug}-${seen}`;
}
/** 链接里的 #锚点 → 拿去找标题的名字：先解码（`#%E5%AE%89%E8%A3%85`），再小写 */
export function anchorTarget(id) {
    let decoded = id;
    try {
        decoded = decodeURIComponent(id);
    }
    catch { /* 不是合法的转义就按原样找 */ }
    return decoded.toLowerCase();
}
const MD_EXTS = new Set([".md", ".mdx", ".markdown"]);
export const isMarkdownFile = (relPath) => MD_EXTS.has(fileExt(relPath));
export const exceedsRichPreviewLimit = (lines, bytes) => lines > MD_MAX_LINES || (bytes !== undefined && bytes > MD_MAX_BYTES);
export function resolveMdHref(currentFilePath, rawHref) {
    const href = rawHref.trim();
    if (!href)
        return { kind: "external", url: "" };
    if (href.startsWith("#"))
        return { kind: "anchor", id: href.slice(1) };
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|(?:mailto|tel|data|javascript|blob|about):)/i.test(href)) {
        return { kind: "external", url: href };
    }
    let p = href;
    let line;
    const hi = p.indexOf("#");
    if (hi >= 0) {
        const lm = /^L(\d+)(?:-L?\d+)?$/i.exec(p.slice(hi + 1));
        if (lm)
            line = Number(lm[1]);
        p = p.slice(0, hi);
    }
    const qi = p.indexOf("?");
    if (qi >= 0)
        p = p.slice(0, qi);
    const lc = /:(\d+)(?::\d+)?$/.exec(p);
    if (lc) {
        line = Number(lc[1]);
        p = p.slice(0, lc.index);
    }
    try {
        p = decodeURIComponent(p);
    }
    catch { /* 保留原串 */ }
    const stack = p.startsWith("/") ? [] : parentDir(currentFilePath).split("/").filter(Boolean);
    for (const seg of p.replace(/^\/+/, "").split("/")) {
        if (!seg || seg === ".")
            continue;
        if (seg === "..") {
            if (stack.length === 0)
                return { kind: "external", url: href };
            stack.pop();
        }
        else
            stack.push(seg);
    }
    const resolved = normalizeRelPath(stack.join("/"));
    if (!resolved)
        return { kind: "external", url: href };
    return { kind: "internal", path: resolved, ...(line && Number.isInteger(line) && line >= 1 ? { line } : {}) };
}
/** 引用套引用、列表套列表、链接和强调互相套，最多解析这么多层；再深的当普通文字（一行一万个 > 曾经把栈撑爆） */
export const MD_MAX_NEST = 32;
const HR_RE = /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/;
const HEADING_START_RE = /^[ \t]{0,3}(#{1,6})(?=[ \t]|$)/;
const HEADING_CLOSE_RE = /(?:^|[ \t])#+$/;
/**
 * 标题行：`#` 到 `######` 后面跟空白，结尾可以再跟一串前面有空白的 `#`。
 * 以前是一条带惰性量词的正则（`(.*?)` 后面跟 `\s*#*\s*$`），「# a」后面一长串空格再跟一个字的行要回溯三次方那么多步，
 * 2000 个空格就卡 1 秒多；而且「# C#」的标题会丢掉末尾的 #。现在分两步走，都是一遍扫完。
 */
function matchHeading(line) {
    const m = HEADING_START_RE.exec(line);
    if (!m)
        return null;
    let text = line.slice(m[0].length).trim();
    const close = HEADING_CLOSE_RE.exec(text);
    if (close)
        text = text.slice(0, close.index).trimEnd();
    return { level: (m[1] ?? "#").length, text };
}
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TABLE_SEP_LINE_RE = /^[|:\- \t]+$/;
const TABLE_SEP_CELL_RE = /^:?-+:?$/;
function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith("|"))
        s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|"))
        s = s.slice(0, -1);
    const cells = [];
    let cur = "";
    for (let i = 0; i < s.length; i++) {
        if (s[i] === "\\" && s[i + 1] === "|") {
            cur += "|";
            i++;
        }
        else if (s[i] === "|") {
            cells.push(cur.trim());
            cur = "";
        }
        else
            cur += s[i];
    }
    cells.push(cur.trim());
    return cells;
}
/**
 * 这一行是表头、下一行是分隔行（`|---|:-:|`）就是表格的开头，回分隔行的各列。
 * 照 GFM：分隔行每列一个 `-` 就够（以前要三个，`| - | - |`、`|:-:|--|` 认不出来）。
 * 分隔行里一根竖线都没有时（就是一串 `-`），只有表头也是单列才算——不然普通的一行「a | b」下面跟一条分割线
 * 会被当成表格；带竖线的分隔行列数和表头对不上的照旧宽容（按多的补齐）。
 */
function tableSeparatorAt(lines, i, end) {
    const head = lines[i] ?? "";
    if (!head.includes("|") || i + 1 >= end)
        return null;
    const sep = (lines[i + 1] ?? "").trim();
    if (!sep.includes("-") || !TABLE_SEP_LINE_RE.test(sep))
        return null;
    const cells = splitTableRow(sep);
    if (!cells.every((c) => TABLE_SEP_CELL_RE.test(c)))
        return null;
    return sep.includes("|") || splitTableRow(head).length === cells.length ? cells : null;
}
const isBlockStart = (lines, i) => {
    const l = lines[i] ?? "";
    return !l.trim() || matchHeading(l) !== null || FENCE_RE.test(l) || QUOTE_RE.test(l) || HR_RE.test(l)
        || UL_RE.test(l) || OL_RE.test(l) || tableSeparatorAt(lines, i, lines.length) !== null;
};
export function parseMarkdown(text) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    return parseBlocks(lines, 0, lines.length, 0);
}
function parseBlocks(lines, start, end, depth) {
    // 套得太深：剩下的当一段普通文字，不再往下递归
    if (depth > MD_MAX_NEST) {
        const text = lines.slice(start, end).map((l) => l.trim()).filter(Boolean).join(" ");
        return text ? [{ type: "paragraph", inlines: [{ type: "text", text }] }] : [];
    }
    const blocks = [];
    let i = start;
    while (i < end) {
        const line = lines[i] ?? "";
        if (!line.trim()) {
            i++;
            continue;
        }
        const fm = FENCE_RE.exec(line);
        if (fm) {
            const m = fm[1] ?? "```";
            const closeRe = new RegExp(`^\\s{0,3}${m[0]}{${m.length},}\\s*$`);
            const codeLines = [];
            for (i++; i < end && !closeRe.test(lines[i] ?? ""); i++)
                codeLines.push(lines[i] ?? "");
            if (i < end)
                i++;
            blocks.push({ type: "code", lang: (fm[2] ?? "").toLowerCase(), lines: codeLines });
            continue;
        }
        const hm = matchHeading(line);
        if (hm) {
            blocks.push({ type: "heading", level: hm.level, inlines: inline(hm.text, depth) });
            i++;
            continue;
        }
        if (HR_RE.test(line)) {
            blocks.push({ type: "hr" });
            i++;
            continue;
        }
        if (QUOTE_RE.test(line)) {
            const q = [];
            while (i < end) {
                const qm = QUOTE_RE.exec(lines[i] ?? "");
                if (!qm)
                    break;
                q.push(qm[1] ?? "");
                i++;
            }
            blocks.push({ type: "blockquote", blocks: parseBlocks(q, 0, q.length, depth + 1) });
            continue;
        }
        const sepCells = tableSeparatorAt(lines, i, end);
        if (sepCells) {
            const hCells = splitTableRow(line);
            const aligns = sepCells.map((c) => c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null);
            const cols = Math.max(hCells.length, aligns.length);
            const pad = (a, v) => { const r = a.slice(0, cols); while (r.length < cols)
                r.push(v); return r; };
            const rows = [];
            for (i += 2; i < end && (lines[i] ?? "").trim() && (lines[i] ?? "").includes("|"); i++) {
                rows.push(pad(splitTableRow(lines[i] ?? ""), "").map((c) => inline(c, depth)));
            }
            blocks.push({ type: "table", aligns: pad(aligns, null), headers: pad(hCells, "").map((c) => inline(c, depth)), rows });
            continue;
        }
        const ulm = UL_RE.exec(line);
        const olm = !ulm ? OL_RE.exec(line) : null;
        if (ulm || olm) {
            const ordered = Boolean(olm);
            const indent = (ulm?.[1] ?? olm?.[1] ?? "").length;
            const items = [];
            while (i < end) {
                const m = ordered ? OL_RE.exec(lines[i] ?? "") : UL_RE.exec(lines[i] ?? "");
                if (!m || (m[1] ?? "").length !== indent)
                    break;
                let body = m[3] ?? "";
                let checked = null;
                const tm = !ordered ? /^\[([ xX])\]\s+(.*)$/.exec(body) : null;
                if (tm) {
                    checked = tm[1]?.toLowerCase() === "x";
                    body = tm[2] ?? "";
                }
                i++;
                const sub = [];
                while (i < end) {
                    const next = lines[i] ?? "";
                    if (!next.trim()) {
                        const after = lines[i + 1] ?? "";
                        if (after.trim() && after.length - after.trimStart().length > indent) {
                            sub.push("");
                            i++;
                            continue;
                        }
                        break;
                    }
                    const ni = next.length - next.trimStart().length;
                    if (ni > indent) {
                        sub.push(next.slice(Math.min(ni, indent + 2)));
                        i++;
                    }
                    else
                        break;
                }
                items.push({ checked, inlines: inline(body, depth), children: sub.length ? parseBlocks(sub, 0, sub.length, depth + 1) : [] });
            }
            blocks.push({ type: "list", ordered, start: olm ? Number(olm[2] ?? "1") : 1, items });
            continue;
        }
        const p = [line.trim()];
        for (i++; i < end && !isBlockStart(lines, i); i++)
            p.push((lines[i] ?? "").trim());
        blocks.push({ type: "paragraph", inlines: inline(p.join(" "), depth) });
    }
    return blocks;
}
/**
 * 一段文字里「往后找闭合」的记账。行内解析对每个 `[`、`(`、`*`、`_`、反引号都要往后找配对；
 * 以前找不到就一直扫到段落末尾，而一段里可以有几万个没配上对的（通配符 `*.ts *.js`、C 指针、没闭合的方括号），
 * 合起来是平方级：120 KB 的一段要 4 秒多，2 MiB 以内能把预览卡上十几分钟。这里保证每种查找合起来只扫一遍：
 * - 括号配对一次用栈算好（和原来「深度回到 0 的第一个」是同一个结果）；
 * - 别的记号「从这儿往后没有了」是单调的——从 p 往后找不到，从更后面找也找不到——记下来直接跳过。
 */
class InlineScan {
    text;
    pairs = new Map();
    dead = new Map();
    constructor(text) {
        this.text = text;
    }
    /** text[at] 是 open 时，和它配对的 close 在哪；没有回 -1 */
    pairOf(open, at) {
        let table = this.pairs.get(open);
        if (!table) {
            const close = open === "[" ? "]" : ")";
            const s = this.text;
            table = new Int32Array(s.length).fill(-1);
            const stack = [];
            for (let i = 0; i < s.length; i++) {
                const c = s[i];
                if (c === "\\") {
                    i++;
                    continue;
                }
                if (c === open)
                    stack.push(i);
                else if (c === close) {
                    const start = stack.pop();
                    if (start !== undefined)
                        table[start] = i;
                }
            }
            this.pairs.set(open, table);
        }
        return table[at] ?? -1;
    }
    search(key, from, find) {
        const dead = this.dead.get(key);
        if (dead !== undefined && from >= dead)
            return -1;
        const found = find();
        if (found < 0)
            this.dead.set(key, from);
        return found;
    }
    /** 同 text.indexOf(mark, from) */
    indexOf(mark, from) {
        return this.search(mark, from, () => this.text.indexOf(mark, from));
    }
    /** 单个 `*` 或 `_` 的闭合：前面不是空格、后面不是同一个字符；`_` 后面紧跟字母数字的不算（蛇形标识符） */
    closingSingle(ch, from) {
        return this.search(`1${ch}`, from, () => {
            const s = this.text;
            for (let i = from; i < s.length; i++) {
                if (s[i] === "\\") {
                    i++;
                    continue;
                }
                if (s[i] === ch && s[i - 1] !== " " && s[i + 1] !== ch) {
                    if (ch === "_" && /[A-Za-z0-9]/.test(s[i + 1] ?? ""))
                        continue;
                    return i;
                }
            }
            return -1;
        });
    }
}
const AUTOLINK_RE = /https?:\/\/[^\s<>()]+/y;
export function parseInline(text) {
    return inline(text, 0);
}
function inline(text, depth) {
    // 链接、强调互相套得太深：当普通文字（5000 层的 [[[…](y)](y)](y) 曾经把栈撑爆）
    if (depth > MD_MAX_NEST)
        return text ? [{ type: "text", text }] : [];
    const out = [];
    const scan = new InlineScan(text);
    let buf = "";
    let i = 0;
    const flush = () => { if (buf) {
        out.push({ type: "text", text: buf });
        buf = "";
    } };
    while (i < text.length) {
        const ch = text[i] ?? "";
        if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text[i + 1] ?? "")) {
            buf += text[i + 1];
            i += 2;
            continue;
        }
        if (ch === "`") {
            let n = 1;
            while (text[i + n] === "`")
                n++;
            const end = scan.indexOf("`".repeat(n), i + n);
            if (end >= 0) {
                flush();
                let code = text.slice(i + n, end);
                if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim())
                    code = code.slice(1, -1);
                out.push({ type: "code", text: code });
                i = end + n;
                continue;
            }
        }
        if ((ch === "!" && text[i + 1] === "[") || ch === "[") {
            const isImg = ch === "!";
            const b0 = isImg ? i + 1 : i;
            const b1 = scan.pairOf("[", b0);
            if (b1 > b0 && text[b1 + 1] === "(") {
                const p1 = scan.pairOf("(", b1 + 1);
                if (p1 > b1 + 1) {
                    flush();
                    const label = text.slice(b0 + 1, b1);
                    const href = text.slice(b1 + 2, p1).trim().replace(/^<(.+)>$/, "$1").split(/\s+"/)[0] ?? "";
                    out.push(isImg ? { type: "image", alt: label, src: href } : { type: "link", href, children: inline(label, depth + 1) });
                    i = p1 + 1;
                    continue;
                }
            }
        }
        if ((text.startsWith("***", i) || text.startsWith("___", i)) && text[i + 3] !== " ") {
            const end = scan.indexOf(text.slice(i, i + 3), i + 3);
            if (end > i + 3) {
                flush();
                out.push({ type: "strong", children: [{ type: "em", children: inline(text.slice(i + 3, end), depth + 1) }] });
                i = end + 3;
                continue;
            }
        }
        if ((text.startsWith("**", i) || text.startsWith("__", i) || text.startsWith("~~", i)) && text[i + 2] !== " ") {
            const mark = text.slice(i, i + 2);
            const end = scan.indexOf(mark, i + 2);
            if (end > i + 2) {
                flush();
                out.push({ type: mark === "~~" ? "del" : "strong", children: inline(text.slice(i + 2, end), depth + 1) });
                i = end + 2;
                continue;
            }
        }
        if ((ch === "*" || ch === "_") && text[i + 1] !== " " && text[i + 1] !== ch) {
            if (!(ch === "_" && i > 0 && /[A-Za-z0-9]/.test(text[i - 1] ?? ""))) {
                const end = scan.closingSingle(ch, i + 1);
                if (end > i + 1) {
                    flush();
                    out.push({ type: "em", children: inline(text.slice(i + 1, end), depth + 1) });
                    i = end + 1;
                    continue;
                }
            }
        }
        if (ch === "h" && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
            AUTOLINK_RE.lastIndex = i;
            const m = AUTOLINK_RE.exec(text);
            if (m) {
                const url = m[0].replace(/[.,;:!?]+$/, "");
                flush();
                out.push({ type: "link", href: url, children: [{ type: "text", text: url }] });
                i += url.length;
                continue;
            }
        }
        buf += ch;
        i++;
    }
    flush();
    return out;
}
