/** 自绘统一/组合 Diff 解析、冲突块解析与行内词级高亮（零第三方依赖，纯函数）。 */
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const COMBINED_HUNK_RE = /^(@{3,})\s+(.+?)\s+\1(.*)$/;
const EMPTY_DIFF = { binary: false, empty: true, additions: 0, deletions: 0, hunks: 0, rows: [] };
export function computeInlineSpans(oldText, newText) {
    if (oldText === newText)
        return null;
    const maxLen = Math.max(oldText.length, newText.length);
    if (maxLen === 0 || maxLen > 1000)
        return null;
    const minLen = Math.min(oldText.length, newText.length);
    let pre = 0;
    while (pre < minLen && oldText.charCodeAt(pre) === newText.charCodeAt(pre))
        pre++;
    let suf = 0;
    while (suf < minLen - pre && oldText.charCodeAt(oldText.length - 1 - suf) === newText.charCodeAt(newText.length - 1 - suf))
        suf++;
    // 别把一个 emoji 从中间劈开（一个字符占两个码元）：公共前缀停在前半个后面、公共后缀从后半个开始的，各退一格。
    // 不退的话「😀 换成 😁」会画成两个 �
    const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
    const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;
    if (pre > 0 && isHigh(oldText.charCodeAt(pre - 1)))
        pre--;
    if (suf > 0 && isLow(oldText.charCodeAt(oldText.length - suf)))
        suf--;
    if (pre + suf === 0 || (pre + suf) / maxLen < 0.25)
        return null;
    const build = (s) => {
        const out = [];
        const midEnd = s.length - suf;
        if (pre > 0)
            out.push({ text: s.slice(0, pre), changed: false });
        if (midEnd > pre)
            out.push({ text: s.slice(pre, midEnd), changed: true });
        if (suf > 0)
            out.push({ text: s.slice(midEnd), changed: false });
        return out;
    };
    return { oldSpans: build(oldText), newSpans: build(newText) };
}
export function parseUnifiedDiff(patch) {
    if (!patch || !patch.trim())
        return { ...EMPTY_DIFF };
    const lines = patch.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "")
        lines.pop();
    let binary = false, additions = 0, deletions = 0, hunks = 0, oldLine = 0, newLine = 0, inHunk = false, combinedCols = 0;
    const rows = [];
    for (const line of lines) {
        if (!inHunk && (line.startsWith("Binary files ") || line === "GIT binary patch")) {
            binary = true;
            continue;
        }
        const hm = HUNK_RE.exec(line);
        if (hm) {
            inHunk = true;
            combinedCols = 0;
            hunks++;
            oldLine = Number(hm[1]);
            newLine = Number(hm[3]);
            rows.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
            continue;
        }
        const cm = COMBINED_HUNK_RE.exec(line);
        if (cm) {
            inHunk = true;
            combinedCols = Math.max(2, (cm[1]?.length ?? 3) - 1);
            hunks++;
            const plus = /\+(\d+)(?:,\d+)?/.exec(cm[2] ?? "");
            oldLine = 0;
            newLine = plus ? Number(plus[1]) : 1;
            rows.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
            continue;
        }
        if (!inHunk)
            continue;
        if (line.startsWith("\\")) {
            rows.push({ kind: "meta", oldLine: null, newLine: null, text: line });
            continue;
        }
        if (combinedCols > 0) {
            const pre = line.slice(0, combinedCols), body = line.slice(combinedCols);
            if (pre.includes("+")) {
                additions++;
                rows.push({ kind: "add", oldLine: null, newLine: newLine++, text: body });
            }
            else if (pre.includes("-")) {
                deletions++;
                rows.push({ kind: "del", oldLine: null, newLine: null, text: body });
            }
            else
                rows.push({ kind: "ctx", oldLine: null, newLine: newLine++, text: body });
            continue;
        }
        const ch = line[0];
        if (ch === "+") {
            additions++;
            rows.push({ kind: "add", oldLine: null, newLine: newLine++, text: line.slice(1) });
        }
        else if (ch === "-") {
            deletions++;
            rows.push({ kind: "del", oldLine: oldLine++, newLine: null, text: line.slice(1) });
        }
        else if (ch === " ")
            rows.push({ kind: "ctx", oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
    }
    for (let i = 0; i < rows.length;) {
        if (rows[i]?.kind !== "del") {
            i++;
            continue;
        }
        const delStart = i;
        while (i < rows.length && rows[i]?.kind === "del")
            i++;
        const addStart = i;
        while (i < rows.length && rows[i]?.kind === "add")
            i++;
        for (let k = 0; k < Math.min(addStart - delStart, i - addStart); k++) {
            const d = rows[delStart + k], a = rows[addStart + k];
            const spans = computeInlineSpans(d.text, a.text);
            if (spans) {
                d.spans = spans.oldSpans;
                a.spans = spans.newSpans;
            }
        }
    }
    return { binary, empty: !binary && rows.length === 0, additions, deletions, hunks, rows };
}
export function buildUntrackedDiff(text) {
    if (!text)
        return { ...EMPTY_DIFF };
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 1 && lines.at(-1) === "")
        lines.pop();
    const rows = [{ kind: "hunk", oldLine: null, newLine: null, text: `@@ -0,0 +1,${lines.length} @@ 新文件` }];
    lines.forEach((t, i) => rows.push({ kind: "add", oldLine: null, newLine: i + 1, text: t }));
    return { binary: false, empty: false, additions: lines.length, deletions: 0, hunks: 1, rows };
}
const CONFLICT_OURS_RE = /^<{7}(?: |$)/;
const CONFLICT_BASE_RE = /^\|{7}(?: |$)/;
const CONFLICT_SPLIT_RE = /^={7}$/;
const CONFLICT_THEIRS_RE = /^>{7}(?: |$)/;
/**
 * 为合并冲突文件构造带冲突标记高亮的视图。标记行要一字不差才算（正文里以七个等号开头的一行——
 * RST / Markdown 的下划线标题——不会提前翻到「对方」）；diff3 风格多出来的 `|||||||` 基线段按没改动的行显示，不算进「我方」。
 */
export function buildConflictDiff(text) {
    if (!text)
        return { ...EMPTY_DIFF };
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 1 && lines.at(-1) === "")
        lines.pop();
    const rows = [];
    let mode = "ctx", additions = 0, deletions = 0, hunks = 0;
    lines.forEach((line, i) => {
        if (mode === "ctx" && CONFLICT_OURS_RE.test(line)) {
            mode = "ours";
            hunks++;
            rows.push({ kind: "hunk", oldLine: null, newLine: i + 1, text: line });
        }
        else if (mode === "ours" && CONFLICT_BASE_RE.test(line)) {
            mode = "base";
            rows.push({ kind: "meta", oldLine: null, newLine: i + 1, text: line });
        }
        else if ((mode === "ours" || mode === "base") && CONFLICT_SPLIT_RE.test(line)) {
            mode = "theirs";
            rows.push({ kind: "meta", oldLine: null, newLine: i + 1, text: line });
        }
        else if (mode !== "ctx" && CONFLICT_THEIRS_RE.test(line)) {
            mode = "ctx";
            rows.push({ kind: "hunk", oldLine: null, newLine: i + 1, text: line });
        }
        else if (mode === "ours") {
            deletions++;
            rows.push({ kind: "del", oldLine: i + 1, newLine: null, text: line });
        }
        else if (mode === "theirs") {
            additions++;
            rows.push({ kind: "add", oldLine: null, newLine: i + 1, text: line });
        }
        else
            rows.push({ kind: "ctx", oldLine: i + 1, newLine: i + 1, text: line });
    });
    return { binary: false, empty: rows.length === 0, additions, deletions, hunks, rows };
}
