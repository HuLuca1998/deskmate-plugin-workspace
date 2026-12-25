/** 轻量零依赖代码高亮器入口：跨行块注释/模板串状态预扫描、正则识别与词法切分。 */
import { KEYWORDS, pushToken, usesCBlockComments } from "./highlight-lang.js";
import { consumeBlockComment, tokenizeConfigLine, tokenizeCssLine, tokenizeHtmlLine, tokenizeJsonLine, tokenizeMarkdownInline } from "./highlight-markup.js";
export { detectLanguage, languageDisplayName, resolveFenceLanguage } from "./highlight-lang.js";
export const MAX_HIGHLIGHT_LINE_LENGTH = 2000;
const REGEX_PREV_KW = new Set(["return", "throw", "case", "in", "of", "typeof", "void", "delete", "await", "yield", "else", "new"]);
function canStartRegex(line, pos) {
    let k = pos - 1;
    while (k >= 0 && /\s/.test(line[k] ?? ""))
        k--;
    if (k < 0)
        return true;
    const ch = line[k] ?? "";
    if ("([,{;:!&=|?+-*%^~".includes(ch))
        return true;
    // `<`、`>` 不算：TSX / JSX 里 `<li><a>x</a></li>` 的 `</a>` 会被当成正则，把到下一个 `/` 为止都染成字符串。
    // 箭头函数后面的照旧算（`s => /re/.test(s)`）
    if (ch === ">")
        return line[k - 1] === "=";
    if (!/[A-Za-z0-9_$]/.test(ch))
        return false;
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1] ?? ""))
        start--;
    return REGEX_PREV_KW.has(line.slice(start, k + 1));
}
function scanRegexEnd(line, pos) {
    let inClass = false;
    for (let i = pos + 1; i < line.length; i++) {
        const ch = line[i];
        if (ch === "\\") {
            i++;
            continue;
        }
        if (ch === "[")
            inClass = true;
        else if (ch === "]")
            inClass = false;
        else if (ch === "/" && !inClass) {
            let j = i + 1;
            while (j < line.length && /[a-z]/i.test(line[j] ?? ""))
                j++;
            return j;
        }
    }
    return -1;
}
/** 预扫描每行起始的跨行块注释与模板字符串状态。 */
export function computeLineStates(lines, lang) {
    const states = new Uint8Array(lines.length);
    const cBlock = usesCBlockComments(lang), htmlBlock = lang === "html", jsLike = lang === "ts";
    if (!cBlock && !htmlBlock)
        return states;
    const openMark = htmlBlock ? "<!--" : "/*", closeMark = htmlBlock ? "-->" : "*/";
    let state = 0;
    for (let i = 0; i < lines.length; i++) {
        states[i] = state;
        const line = lines[i] ?? "";
        // 超长的行 tokenizeLine 本来就不染色；这里也别逐字扫——一行里几万个「像正则开头」的 / 每个都要扫到行尾
        if (line.length > MAX_HIGHLIGHT_LINE_LENGTH)
            continue;
        for (let pos = 0; pos < line.length;) {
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
export function tokenizeLine(line, lang, startState = 0) {
    if (!line)
        return [];
    if (lang === "plain" || line.length > MAX_HIGHLIGHT_LINE_LENGTH)
        return [{ type: "plain", text: line }];
    if (lang === "diff")
        return [{ type: line.startsWith("@@") ? "kw" : line.startsWith("+") ? "str" : line.startsWith("-") ? "tag" : "plain", text: line }];
    if (lang === "md") {
        if (/^\s{0,3}#{1,6}\s/.test(line))
            return [{ type: "kw", text: line }];
        if (/^\s*(?:```|>\s?)/.test(line))
            return [{ type: "com", text: line }];
        return tokenizeMarkdownInline(line);
    }
    if (lang === "yaml" || lang === "toml")
        return tokenizeConfigLine(line);
    if (lang === "html")
        return tokenizeHtmlLine(line, startState);
    if (lang === "css")
        return tokenizeCssLine(line, startState);
    if (lang === "json")
        return tokenizeJsonLine(line, startState);
    const out = [];
    const kws = KEYWORDS[lang], cCom = lang !== "py" && lang !== "sh", hashCom = lang === "py" || lang === "sh";
    let i = 0, inBlock = startState === 1, inTpl = startState === 2;
    while (i < line.length) {
        if (inBlock || (cCom && line.startsWith("/*", i))) {
            const bc = consumeBlockComment(line, i, out, "/*", "*/", inBlock);
            i = bc.next;
            inBlock = !bc.closed;
            continue;
        }
        if (inTpl) {
            let j = i;
            while (j < line.length && line[j] !== "`")
                j += line[j] === "\\" ? 2 : 1;
            pushToken(out, "str", line.slice(i, Math.min(line.length, j + 1)));
            if (j < line.length) {
                i = j + 1;
                inTpl = false;
            }
            else
                break;
            continue;
        }
        if ((cCom && line.startsWith("//", i)) || (hashCom && line[i] === "#") || (lang === "sql" && line.startsWith("--", i))) {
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
        const num = /\d/.test(ch) ? /^(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?)/.exec(line.slice(i)) : null;
        if (num) {
            pushToken(out, "num", num[0]);
            i += num[0].length;
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let j = i + 1;
            while (j < line.length && /[A-Za-z0-9_$]/.test(line[j] ?? ""))
                j++;
            const word = line.slice(i, j);
            pushToken(out, kws?.has(word) ? "kw" : /^[A-Z][A-Za-z0-9_]*$/.test(word) ? "type" : line[j] === "(" ? "fn" : "plain", word);
            i = j;
            continue;
        }
        pushToken(out, /[=+\-*/<>!&|?:.,;{}()[\]]/.test(ch) ? "op" : "plain", ch);
        i++;
    }
    return out;
}
