/**
 * 自绘统一 Diff 解析器与行内词级高亮（零第三方依赖，纯函数）。
 */
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
/**
 * 计算一对删/增行的行内差异片段（公共前缀 + 中间变化 + 公共后缀），
 * 仅在两行有明显共同上下文时突出变化区间，避免完全无关的两行整行发花。
 */
export function computeInlineSpans(oldText, newText) {
    if (oldText === newText)
        return null;
    const maxLen = Math.max(oldText.length, newText.length);
    if (maxLen === 0 || maxLen > 1000)
        return null;
    let prefix = 0;
    const minLen = Math.min(oldText.length, newText.length);
    while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
        prefix++;
    }
    let suffix = 0;
    while (suffix < minLen - prefix &&
        oldText.charCodeAt(oldText.length - 1 - suffix) ===
            newText.charCodeAt(newText.length - 1 - suffix)) {
        suffix++;
    }
    const shared = prefix + suffix;
    // 共同部分太少（< 25%）说明是整行重写，不画零碎高亮
    if (shared === 0 || shared / maxLen < 0.25)
        return null;
    const build = (str) => {
        const out = [];
        const midEnd = str.length - suffix;
        if (prefix > 0)
            out.push({ text: str.slice(0, prefix), changed: false });
        if (midEnd > prefix)
            out.push({ text: str.slice(prefix, midEnd), changed: true });
        if (suffix > 0)
            out.push({ text: str.slice(midEnd), changed: false });
        return out;
    };
    return { oldSpans: build(oldText), newSpans: build(newText) };
}
/** 解析 git diff unified patch 为可渲染的行列表与统计信息。 */
export function parseUnifiedDiff(patch) {
    if (!patch || !patch.trim()) {
        return { binary: false, empty: true, additions: 0, deletions: 0, hunks: 0, rows: [] };
    }
    const lines = patch.replace(/\r\n/g, "\n").split("\n");
    // git diff 末尾通常有一个尾随换行，拆出最后一个空串不计作代码行
    if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }
    let binary = false;
    let additions = 0;
    let deletions = 0;
    let hunks = 0;
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    const rows = [];
    for (const line of lines) {
        if (!inHunk &&
            (line.startsWith("Binary files ") || line === "GIT binary patch")) {
            binary = true;
            continue;
        }
        const hunkMatch = HUNK_RE.exec(line);
        if (hunkMatch) {
            inHunk = true;
            hunks++;
            oldLine = Number(hunkMatch[1]);
            newLine = Number(hunkMatch[3]);
            rows.push({
                kind: "hunk",
                oldLine: null,
                newLine: null,
                text: line,
            });
            continue;
        }
        if (!inHunk)
            continue;
        if (line.startsWith("+")) {
            additions++;
            rows.push({
                kind: "add",
                oldLine: null,
                newLine: newLine++,
                text: line.slice(1),
            });
        }
        else if (line.startsWith("-")) {
            deletions++;
            rows.push({
                kind: "del",
                oldLine: oldLine++,
                newLine: null,
                text: line.slice(1),
            });
        }
        else if (line.startsWith(" ")) {
            rows.push({
                kind: "ctx",
                oldLine: oldLine++,
                newLine: newLine++,
                text: line.slice(1),
            });
        }
        else if (line.startsWith("\\")) {
            rows.push({
                kind: "meta",
                oldLine: null,
                newLine: null,
                text: line,
            });
        }
    }
    // 为紧挨着的删行块 + 增行块计算行内变化片段
    let i = 0;
    while (i < rows.length) {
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
        const pairs = Math.min(addStart - delStart, i - addStart);
        for (let k = 0; k < pairs; k++) {
            const delRow = rows[delStart + k];
            const addRow = rows[addStart + k];
            if (!delRow || !addRow)
                continue;
            const spans = computeInlineSpans(delRow.text, addRow.text);
            if (spans) {
                delRow.spans = spans.oldSpans;
                addRow.spans = spans.newSpans;
            }
        }
    }
    return {
        binary,
        empty: !binary && rows.length === 0,
        additions,
        deletions,
        hunks,
        rows,
    };
}
/** 为未跟踪文本文件构造全新增视图，便于在 Git 页直接审阅新文件内容。 */
export function buildUntrackedDiff(text) {
    if (text.length === 0) {
        return { binary: false, empty: true, additions: 0, deletions: 0, hunks: 0, rows: [] };
    }
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "")
        lines.pop();
    const rows = [
        {
            kind: "hunk",
            oldLine: null,
            newLine: null,
            text: `@@ -0,0 +1,${lines.length} @@ 新文件`,
        },
    ];
    for (let i = 0; i < lines.length; i++) {
        rows.push({
            kind: "add",
            oldLine: null,
            newLine: i + 1,
            text: lines[i] ?? "",
        });
    }
    return {
        binary: false,
        empty: false,
        additions: lines.length,
        deletions: 0,
        hunks: 1,
        rows,
    };
}
