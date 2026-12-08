/** 标记语言、样式表与配置类格式（Markdown / YAML / TOML / HTML / CSS / JSON）单行词法切分器。 */
import { pushToken } from "./highlight-lang.js";
/** 共用块注释消费辅助：命中返回新下标，未命中返回 -1。 */
export function consumeBlockComment(line, i, out, open, close, inside) {
    if (!inside && !line.startsWith(open, i))
        return null;
    const end = line.indexOf(close, inside ? i : i + open.length);
    if (end < 0) {
        pushToken(out, "com", line.slice(i));
        return { next: line.length, closed: false };
    }
    pushToken(out, "com", line.slice(i, end + close.length));
    return { next: end + close.length, closed: true };
}
export function tokenizeMarkdownInline(line) {
    const out = [];
    for (let i = 0; i < line.length;) {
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
        pushToken(out, "plain", line[i++] ?? "");
    }
    return out;
}
export function tokenizeConfigLine(line) {
    if (line.trimStart().startsWith("#"))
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
    const rest = m[4] ?? "", t = rest.trim();
    pushToken(out, /^(true|false|null)$/i.test(t) ? "kw" : /^-?\d+(?:\.\d+)?$/.test(t) ? "num" : /^["']/.test(t) ? "str" : "plain", rest);
    return out;
}
export function tokenizeHtmlLine(line, startState) {
    const out = [];
    let i = 0, inCom = startState === 1;
    while (i < line.length) {
        const bc = consumeBlockComment(line, i, out, "<!--", "-->", inCom);
        if (bc) {
            i = bc.next;
            inCom = !bc.closed;
            continue;
        }
        if (line[i] === "<") {
            const close = line.indexOf(">", i);
            const chunk = close < 0 ? line.slice(i) : line.slice(i, close + 1);
            const tm = /^(<\/?[A-Za-z0-9:_-]+)([\s\S]*?)(\/?>?)$/.exec(chunk);
            if (tm) {
                pushToken(out, "tag", tm[1] ?? "");
                const attrs = tm[2] ?? "";
                for (let a = 0; a < attrs.length;) {
                    const q = attrs[a];
                    if (q === "\"" || q === "'") {
                        const endQ = attrs.indexOf(q, a + 1);
                        const slice = endQ < 0 ? attrs.slice(a) : attrs.slice(a, endQ + 1);
                        pushToken(out, "str", slice);
                        a += slice.length;
                    }
                    else if (/[A-Za-z_-]/.test(q ?? "")) {
                        let b = a + 1;
                        while (b < attrs.length && /[A-Za-z0-9:_-]/.test(attrs[b] ?? ""))
                            b++;
                        pushToken(out, "prop", attrs.slice(a, b));
                        a = b;
                    }
                    else
                        pushToken(out, "op", attrs[a++] ?? "");
                }
                pushToken(out, "tag", tm[3] ?? "");
            }
            else
                pushToken(out, "tag", chunk);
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
    let i = 0, inBlock = startState === 1;
    while (i < line.length) {
        const bc = consumeBlockComment(line, i, out, "/*", "*/", inBlock);
        if (bc) {
            i = bc.next;
            inBlock = !bc.closed;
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
            const next = line.slice(j).trimStart()[0];
            pushToken(out, next === ":" ? "prop" : next === "(" ? "fn" : "plain", line.slice(i, j));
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
    let i = 0, inBlock = startState === 1;
    while (i < line.length) {
        const bc = consumeBlockComment(line, i, out, "/*", "*/", inBlock);
        if (bc) {
            i = bc.next;
            inBlock = !bc.closed;
            continue;
        }
        if (line.startsWith("//", i)) {
            pushToken(out, "com", line.slice(i));
            break;
        }
        const ch = line[i] ?? "";
        if (ch === "\"") {
            let j = i + 1;
            while (j < line.length && line[j] !== "\"")
                j += line[j] === "\\" ? 2 : 1;
            pushToken(out, line.slice(j + 1).trimStart().startsWith(":") ? "prop" : "str", line.slice(i, Math.min(line.length, j + 1)));
            i = j + 1;
            continue;
        }
        const num = /[0-9-]/.test(ch) ? /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(line.slice(i)) : null;
        if (num) {
            pushToken(out, "num", num[0]);
            i += num[0].length;
            continue;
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
