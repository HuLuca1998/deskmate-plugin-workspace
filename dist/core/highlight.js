/**
 * 轻量零依赖代码高亮器入口：跨行块注释状态预扫描、通用代码词法切分与语言分发。
 * 所有词法类仅映射到主题变量（--primary / --ok / --warn / --destructive / --muted-foreground），零写死颜色。
 */
import { KEYWORDS, pushToken, usesCBlockComments, } from "./highlight-lang.js";
import { tokenizeConfigLine, tokenizeCssLine, tokenizeHtmlLine, tokenizeJsonLine, tokenizeMarkdownInline, } from "./highlight-markup.js";
export { detectLanguage, languageDisplayName, resolveFenceLanguage, } from "./highlight-lang.js";
const REGEX_PREV_KW = new Set([
    "return", "throw", "case", "in", "of", "typeof", "void", "delete", "await", "yield", "else", "new",
]);
function canStartRegex(line, pos) {
    let k = pos - 1;
    while (k >= 0 && /\s/.test(line[k] ?? ""))
        k--;
    if (k < 0)
        return true;
    const ch = line[k] ?? "";
    if ("([,{;:!&=|?+-*%^~<>".includes(ch))
        return true;
    if (/[A-Za-z0-9_$]/.test(ch)) {
        let start = k;
        while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1] ?? ""))
            start--;
        return REGEX_PREV_KW.has(line.slice(start, k + 1));
    }
    return false;
}
/** 扫描 JS/TS 正则字面量结束下标（含标志位）；未闭合返回 -1。 */
function scanRegexEnd(line, pos) {
    let i = pos + 1;
    let inClass = false;
    while (i < line.length) {
        const ch = line[i];
        if (ch === "\\") {
            i += 2;
            continue;
        }
        if (ch === "[")
            inClass = true;
        else if (ch === "]")
            inClass = false;
        else if (ch === "/" && !inClass) {
            i++;
            while (i < line.length && /[a-z]/i.test(line[i] ?? ""))
                i++;
            return i;
        }
        i++;
    }
    return -1;
}
/** 预扫描每行起始的跨行块注释与模板字符串状态，供虚拟滚动按需高亮单行。 */
export function computeLineStates(lines, lang) {
    const states = new Uint8Array(lines.length);
    const cBlock = usesCBlockComments(lang);
    const htmlBlock = lang === "html";
    const jsLike = lang === "ts";
    if (!cBlock && !htmlBlock)
        return states;
    const openMark = htmlBlock ? "<!--" : "/*";
    const closeMark = htmlBlock ? "-->" : "*/";
    let state = 0;
    for (let i = 0; i < lines.length; i++) {
        states[i] = state;
        const line = lines[i] ?? "";
        let pos = 0;
        while (pos < line.length) {
            if (state === 1) {
                const end = line.indexOf(closeMark, pos);
                if (end < 0)
                    break;
                state = 0;
                pos = end + closeMark.length;
            }
            else if (state === 2) {
                if (line[pos] === "\\")
                    pos += 2;
                else if (line[pos] === "`") {
                    state = 0;
                    pos++;
                }
                else
                    pos++;
            }
            else {
                const ch = line[pos];
                if (jsLike && ch === "`") {
                    state = 2;
                    pos++;
                    continue;
                }
                if (!htmlBlock && (ch === "\"" || ch === "'")) {
                    pos++;
                    while (pos < line.length) {
                        if (line[pos] === "\\")
                            pos += 2;
                        else if (line[pos] === ch) {
                            pos++;
                            break;
                        }
                        else
                            pos++;
                    }
                    continue;
                }
                if (cBlock && ch === "/" && line[pos + 1] === "/")
                    break;
                if (line.startsWith(openMark, pos)) {
                    state = 1;
                    pos += openMark.length;
                    continue;
                }
                if (jsLike && ch === "/" && canStartRegex(line, pos)) {
                    const end = scanRegexEnd(line, pos);
                    if (end > pos) {
                        pos = end;
                        continue;
                    }
                }
                pos++;
            }
        }
    }
    return states;
}
export const MAX_HIGHLIGHT_LINE_LENGTH = 2000;
/** 对单行代码执行词法切分，返回合并后的 Token 数组；超长行直接退回纯文本。 */
export function tokenizeLine(line, lang, startState = 0) {
    if (!line)
        return [];
    if (lang === "plain" || line.length > MAX_HIGHLIGHT_LINE_LENGTH)
        return [{ type: "plain", text: line }];
    if (lang === "diff") {
        if (line.startsWith("@@"))
            return [{ type: "kw", text: line }];
        if (line.startsWith("+"))
            return [{ type: "str", text: line }];
        if (line.startsWith("-"))
            return [{ type: "tag", text: line }];
        return [{ type: "plain", text: line }];
    }
    if (lang === "md") {
        if (/^\s{0,3}#{1,6}\s/.test(line))
            return [{ type: "kw", text: line }];
        if (/^\s*```/.test(line))
            return [{ type: "com", text: line }];
        if (/^\s*>\s?/.test(line))
            return [{ type: "com", text: line }];
        return tokenizeMarkdownInline(line);
    }
    if (lang === "yaml" || lang === "toml") {
        return tokenizeConfigLine(line);
    }
    if (lang === "html") {
        return tokenizeHtmlLine(line, startState);
    }
    if (lang === "css") {
        return tokenizeCssLine(line, startState);
    }
    if (lang === "json") {
        return tokenizeJsonLine(line, startState);
    }
    return tokenizeCodeLine(line, lang, startState);
}
function tokenizeCodeLine(line, lang, startState) {
    const out = [];
    const kws = KEYWORDS[lang];
    const cComments = lang !== "py" && lang !== "sh";
    const hashComments = lang === "py" || lang === "sh";
    const dashComments = lang === "sql";
    let i = 0;
    let inBlock = startState === 1;
    let inTemplate = startState === 2;
    while (i < line.length) {
        if (inBlock) {
            const end = line.indexOf("*/", i);
            if (end < 0) {
                pushToken(out, "com", line.slice(i));
                break;
            }
            pushToken(out, "com", line.slice(i, end + 2));
            i = end + 2;
            inBlock = false;
            continue;
        }
        if (inTemplate) {
            let j = i;
            while (j < line.length && line[j] !== "`")
                j += line[j] === "\\" ? 2 : 1;
            pushToken(out, "str", line.slice(i, Math.min(line.length, j + 1)));
            if (j < line.length) {
                i = j + 1;
                inTemplate = false;
            }
            else
                break;
            continue;
        }
        if (cComments && line.startsWith("/*", i)) {
            const end = line.indexOf("*/", i + 2);
            if (end < 0) {
                pushToken(out, "com", line.slice(i));
                break;
            }
            pushToken(out, "com", line.slice(i, end + 2));
            i = end + 2;
            continue;
        }
        if ((cComments && line.startsWith("//", i)) ||
            (hashComments && line[i] === "#") ||
            (dashComments && line.startsWith("--", i))) {
            pushToken(out, "com", line.slice(i));
            break;
        }
        const ch = line[i] ?? "";
        if (lang === "ts" && ch === "/" && canStartRegex(line, i)) {
            const end = scanRegexEnd(line, i);
            if (end > i) {
                pushToken(out, "str", line.slice(i, end));
                i = end;
                continue;
            }
        }
        if (ch === "\"" || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < line.length && line[j] !== ch)
                j += line[j] === "\\" ? 2 : 1;
            pushToken(out, "str", line.slice(i, Math.min(line.length, j + 1)));
            i = j + 1;
            continue;
        }
        if (/\d/.test(ch)) {
            const m = /^(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?)/.exec(line.slice(i));
            if (m) {
                pushToken(out, "num", m[0]);
                i += m[0].length;
                continue;
            }
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let j = i + 1;
            while (j < line.length && /[A-Za-z0-9_$]/.test(line[j] ?? ""))
                j++;
            const word = line.slice(i, j);
            if (kws?.has(word)) {
                pushToken(out, "kw", word);
            }
            else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
                pushToken(out, "type", word);
            }
            else if (line[j] === "(") {
                pushToken(out, "fn", word);
            }
            else {
                pushToken(out, "plain", word);
            }
            i = j;
            continue;
        }
        pushToken(out, /[=+\-*/<>!&|?:.,;{}()[\]]/.test(ch) ? "op" : "plain", ch);
        i++;
    }
    return out;
}
