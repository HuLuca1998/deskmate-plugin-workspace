/**
 * 标记语言、样式表与配置类格式（Markdown / YAML / TOML / HTML / CSS / JSON）单行词法切分器。
 */
import { pushToken } from "./highlight-lang.js";
export function tokenizeMarkdownInline(line) {
    const out = [];
    let i = 0;
    while (i < line.length) {
        if (line[i] === "`") {
            const end = line.indexOf("`", i + 1);
            if (end > i) {
                pushToken(out, "str", line.slice(i, end + 1));
                i = end + 1;
                continue;
            }
        }
        if (line.startsWith("**", i)) {
            const end = line.indexOf("**", i + 2);
            if (end > i) {
                pushToken(out, "type", line.slice(i, end + 2));
                i = end + 2;
                continue;
            }
        }
        pushToken(out, "plain", line[i] ?? "");
        i++;
    }
    return out;
}
export function tokenizeConfigLine(line) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#"))
        return [{ type: "com", text: line }];
    if (/^\s*\[.+\]\s*$/.test(line))
        return [{ type: "kw", text: line }];
    const m = /^(\s*)([A-Za-z0-9_.-]+)(\s*[:=]\s*)(.*)$/.exec(line);
    if (!m)
        return [{ type: "plain", text: line }];
    const out = [];
    pushToken(out, "plain", m[1] ?? "");
    pushToken(out, "prop", m[2] ?? "");
    pushToken(out, "op", m[3] ?? "");
    const rest = m[4] ?? "";
    if (/^(true|false|null)$/i.test(rest.trim()))
        pushToken(out, "kw", rest);
    else if (/^-?\d+(?:\.\d+)?$/.test(rest.trim()))
        pushToken(out, "num", rest);
    else if (/^["']/.test(rest.trim()))
        pushToken(out, "str", rest);
    else
        pushToken(out, "plain", rest);
    return out;
}
export function tokenizeHtmlLine(line, startState) {
    const out = [];
    let i = 0;
    let inComment = startState === 1;
    while (i < line.length) {
        if (inComment) {
            const end = line.indexOf("-->", i);
            if (end < 0) {
                pushToken(out, "com", line.slice(i));
                break;
            }
            pushToken(out, "com", line.slice(i, end + 3));
            i = end + 3;
            inComment = false;
            continue;
        }
        if (line.startsWith("<!--", i)) {
            inComment = true;
            const end = line.indexOf("-->", i + 4);
            if (end < 0) {
                pushToken(out, "com", line.slice(i));
                break;
            }
            pushToken(out, "com", line.slice(i, end + 3));
            i = end + 3;
            inComment = false;
            continue;
        }
        if (line[i] === "<") {
            const close = line.indexOf(">", i);
            const chunk = close < 0 ? line.slice(i) : line.slice(i, close + 1);
            const tagMatch = /^(<\/?[A-Za-z0-9:_-]+)([\s\S]*?)(\/?>?)$/.exec(chunk);
            if (tagMatch) {
                pushToken(out, "tag", tagMatch[1] ?? "");
                const attrs = tagMatch[2] ?? "";
                let a = 0;
                while (a < attrs.length) {
                    const quote = attrs[a];
                    if (quote === "\"" || quote === "'") {
                        const endQ = attrs.indexOf(quote, a + 1);
                        const slice = endQ < 0 ? attrs.slice(a) : attrs.slice(a, endQ + 1);
                        pushToken(out, "str", slice);
                        a += slice.length;
                    }
                    else if (/[A-Za-z_-]/.test(attrs[a] ?? "")) {
                        let b = a + 1;
                        while (b < attrs.length && /[A-Za-z0-9:_-]/.test(attrs[b] ?? ""))
                            b++;
                        pushToken(out, "prop", attrs.slice(a, b));
                        a = b;
                    }
                    else {
                        pushToken(out, "op", attrs[a] ?? "");
                        a++;
                    }
                }
                pushToken(out, "tag", tagMatch[3] ?? "");
            }
            else {
                pushToken(out, "tag", chunk);
            }
            i += chunk.length;
            continue;
        }
        const nextLt = line.indexOf("<", i);
        const plain = nextLt < 0 ? line.slice(i) : line.slice(i, nextLt);
        pushToken(out, "plain", plain);
        i += plain.length;
    }
    return out;
}
export function tokenizeCssLine(line, startState) {
    const out = [];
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
        if (line.startsWith("/*", i)) {
            const end = line.indexOf("*/", i + 2);
            if (end < 0) {
                pushToken(out, "com", line.slice(i));
                break;
            }
            pushToken(out, "com", line.slice(i, end + 2));
            i = end + 2;
            continue;
        }
        const ch = line[i] ?? "";
        if (ch === "\"" || ch === "'") {
            let j = i + 1;
            while (j < line.length && line[j] !== ch)
                j += line[j] === "\\" ? 2 : 1;
            pushToken(out, "str", line.slice(i, Math.min(line.length, j + 1)));
            i = j + 1;
            continue;
        }
        if (ch === "@" || (ch === "-" && line[i + 1] === "-")) {
            let j = i + 1;
            while (j < line.length && /[A-Za-z0-9_-]/.test(line[j] ?? ""))
                j++;
            pushToken(out, ch === "@" ? "kw" : "prop", line.slice(i, j));
            i = j;
            continue;
        }
        if (/\d/.test(ch)) {
            let j = i + 1;
            while (j < line.length && /[0-9.%a-zA-Z]/.test(line[j] ?? ""))
                j++;
            pushToken(out, "num", line.slice(i, j));
            i = j;
            continue;
        }
        if (/[A-Za-z_-]/.test(ch)) {
            let j = i + 1;
            while (j < line.length && /[A-Za-z0-9_-]/.test(line[j] ?? ""))
                j++;
            const word = line.slice(i, j);
            const nextNonWs = line.slice(j).trimStart()[0];
            if (nextNonWs === ":")
                pushToken(out, "prop", word);
            else if (nextNonWs === "(")
                pushToken(out, "fn", word);
            else
                pushToken(out, "plain", word);
            i = j;
            continue;
        }
        pushToken(out, /[{}():;,]/.test(ch) ? "op" : "plain", ch);
        i++;
    }
    return out;
}
export function tokenizeJsonLine(line, startState) {
    const out = [];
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
        if (line.startsWith("//", i)) {
            pushToken(out, "com", line.slice(i));
            break;
        }
        if (line.startsWith("/*", i)) {
            const end = line.indexOf("*/", i + 2);
            if (end < 0) {
                pushToken(out, "com", line.slice(i));
                break;
            }
            pushToken(out, "com", line.slice(i, end + 2));
            i = end + 2;
            continue;
        }
        const ch = line[i] ?? "";
        if (ch === "\"") {
            let j = i + 1;
            while (j < line.length && line[j] !== "\"")
                j += line[j] === "\\" ? 2 : 1;
            const str = line.slice(i, Math.min(line.length, j + 1));
            const after = line.slice(j + 1).trimStart();
            pushToken(out, after.startsWith(":") ? "prop" : "str", str);
            i = j + 1;
            continue;
        }
        if (/[0-9-]/.test(ch) && /^-?\d/.test(line.slice(i))) {
            const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(line.slice(i));
            if (m) {
                pushToken(out, "num", m[0]);
                i += m[0].length;
                continue;
            }
        }
        const kw = /^(?:true|false|null)\b/.exec(line.slice(i));
        if (kw) {
            pushToken(out, "kw", kw[0]);
            i += kw[0].length;
            continue;
        }
        pushToken(out, /[{}\[\]:,]/.test(ch) ? "op" : "plain", ch);
        i++;
    }
    return out;
}
