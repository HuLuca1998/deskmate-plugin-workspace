/**
 * 轻量零依赖代码高亮器入口：跨行块注释状态预扫描、通用代码词法切分与语言分发。
 * 所有词法类仅映射到主题变量（--primary / --ok / --warn / --destructive / --muted-foreground），零写死颜色。
 */
import { KEYWORDS, pushToken, usesCBlockComments, } from "./highlight-lang.js";
import { tokenizeConfigLine, tokenizeCssLine, tokenizeHtmlLine, tokenizeJsonLine, tokenizeMarkdownInline, } from "./highlight-markup.js";
export { detectLanguage, resolveFenceLanguage, } from "./highlight-lang.js";
/** 预扫描每行起始的跨行注释状态，供虚拟滚动按需高亮单行。 */
export function computeLineStates(lines, lang) {
    const states = new Uint8Array(lines.length);
    const cBlock = usesCBlockComments(lang);
    const htmlBlock = lang === "html";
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
            else {
                const ch = line[pos];
                if (!htmlBlock && (ch === "\"" || ch === "'" || ch === "`")) {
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
                if (cBlock && line[pos] === "/" && line[pos + 1] === "/")
                    break;
                if (line.startsWith(openMark, pos)) {
                    state = 1;
                    pos += openMark.length;
                }
                else {
                    pos++;
                }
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
