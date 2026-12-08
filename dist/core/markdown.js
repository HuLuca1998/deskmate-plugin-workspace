/** 零依赖 Markdown 解析器（纯 AST，无 DOM / innerHTML）。 */
import { fileExt, normalizeRelPath, parentDir } from "./format.js";
export const MD_MAX_BYTES = 2 * 1024 * 1024;
export const MD_MAX_LINES = 50_000;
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
const HR_RE = /^\s{0,3}(?:(\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/;
const HEADING_RE = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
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
const isBlockStart = (lines, i) => {
    const l = lines[i] ?? "";
    return !l.trim() || HEADING_RE.test(l) || FENCE_RE.test(l) || QUOTE_RE.test(l) || HR_RE.test(l)
        || UL_RE.test(l) || OL_RE.test(l) || (l.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1] ?? ""));
};
export function parseMarkdown(text) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    return parseBlocks(lines, 0, lines.length);
}
function parseBlocks(lines, start, end) {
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
        const hm = HEADING_RE.exec(line);
        if (hm) {
            blocks.push({ type: "heading", level: Math.min(6, (hm[1] ?? "#").length), inlines: parseInline(hm[2] ?? "") });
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
            blocks.push({ type: "blockquote", blocks: parseBlocks(q, 0, q.length) });
            continue;
        }
        if (line.includes("|") && i + 1 < end && TABLE_SEP_RE.test(lines[i + 1] ?? "")) {
            const hCells = splitTableRow(line);
            const aligns = splitTableRow(lines[i + 1] ?? "").map((c) => c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null);
            const cols = Math.max(hCells.length, aligns.length);
            const pad = (a, v) => { const r = a.slice(0, cols); while (r.length < cols)
                r.push(v); return r; };
            const rows = [];
            for (i += 2; i < end && (lines[i] ?? "").trim() && (lines[i] ?? "").includes("|"); i++) {
                rows.push(pad(splitTableRow(lines[i] ?? ""), "").map(parseInline));
            }
            blocks.push({ type: "table", aligns: pad(aligns, null), headers: pad(hCells, "").map(parseInline), rows });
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
                items.push({ checked, inlines: parseInline(body), children: sub.length ? parseBlocks(sub, 0, sub.length) : [] });
            }
            blocks.push({ type: "list", ordered, start: olm ? Number(olm[2] ?? "1") : 1, items });
            continue;
        }
        const p = [line.trim()];
        for (i++; i < end && !isBlockStart(lines, i); i++)
            p.push((lines[i] ?? "").trim());
        blocks.push({ type: "paragraph", inlines: parseInline(p.join(" ")) });
    }
    return blocks;
}
function findPair(s, open, close, from) {
    let depth = 0;
    for (let i = from; i < s.length; i++) {
        if (s[i] === "\\") {
            i++;
            continue;
        }
        if (s[i] === open)
            depth++;
        else if (s[i] === close && --depth === 0)
            return i;
    }
    return -1;
}
function findClosingSingle(s, ch, from) {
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
}
export function parseInline(text) {
    const out = [];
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
            const end = text.indexOf("`".repeat(n), i + n);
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
            const b1 = findPair(text, "[", "]", b0);
            if (b1 > b0 && text[b1 + 1] === "(") {
                const p1 = findPair(text, "(", ")", b1 + 1);
                if (p1 > b1 + 1) {
                    flush();
                    const label = text.slice(b0 + 1, b1);
                    const href = text.slice(b1 + 2, p1).trim().replace(/^<(.+)>$/, "$1").split(/\s+"/)[0] ?? "";
                    out.push(isImg ? { type: "image", alt: label, src: href } : { type: "link", href, children: parseInline(label) });
                    i = p1 + 1;
                    continue;
                }
            }
        }
        if ((text.startsWith("***", i) || text.startsWith("___", i)) && text[i + 3] !== " ") {
            const end = text.indexOf(text.slice(i, i + 3), i + 3);
            if (end > i + 3) {
                flush();
                out.push({ type: "strong", children: [{ type: "em", children: parseInline(text.slice(i + 3, end)) }] });
                i = end + 3;
                continue;
            }
        }
        if ((text.startsWith("**", i) || text.startsWith("__", i) || text.startsWith("~~", i)) && text[i + 2] !== " ") {
            const mark = text.slice(i, i + 2);
            const end = text.indexOf(mark, i + 2);
            if (end > i + 2) {
                flush();
                out.push({ type: mark === "~~" ? "del" : "strong", children: parseInline(text.slice(i + 2, end)) });
                i = end + 2;
                continue;
            }
        }
        if ((ch === "*" || ch === "_") && text[i + 1] !== " " && text[i + 1] !== ch) {
            if (!(ch === "_" && i > 0 && /[A-Za-z0-9]/.test(text[i - 1] ?? ""))) {
                const end = findClosingSingle(text, ch, i + 1);
                if (end > i + 1) {
                    flush();
                    out.push({ type: "em", children: parseInline(text.slice(i + 1, end)) });
                    i = end + 1;
                    continue;
                }
            }
        }
        if (ch === "h" && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
            const m = /^https?:\/\/[^\s<>()]+/.exec(text.slice(i));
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
