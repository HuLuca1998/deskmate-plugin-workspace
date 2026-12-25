/**
 * 预览视图的文本预览器（代码与 Markdown 共用）：语法高亮的虚拟滚动、自动换行、Markdown 渲染与源码。
 * 从 preview-stage.ts 分出来（单文件 ≤ 500 行）。
 */
import { textPreviewBanner } from "../core/files-state.js";
import { formatBytes } from "../core/format.js";
import { languageDisplayName, tokenizeLine } from "../core/highlight.js";
import { computeLineScrollTop, computeVisibleLines, visibleRowsByOffset } from "../core/open-follow.js";
import { el } from "./icons.js";
import { buildMarkdownDocument } from "./markdown-view.js";
import { VirtualList } from "./virtual-list.js";
const CODE_ROW_HEIGHT = 20;
const WORD_WRAP_LINE_CAP = 4000;
const reducedMotion = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
function renderCodeLine(text, idx, lang, states, digits, flashLine, targetLine = 0) {
    const row = el("div", flashLine === idx + 1 ? "code-line is-flash" : targetLine === idx + 1 ? "code-line is-target" : "code-line");
    const ln = el("span", "code-ln mono", String(idx + 1));
    ln.style.width = `${Math.max(34, digits * 7.5 + 16)}px`;
    const code = el("span", "code-txt mono");
    const tokens = tokenizeLine(text, lang, (states[idx] ?? 0));
    if (!tokens.length)
        code.textContent = " ";
    else
        for (const t of tokens)
            code.appendChild(t.type === "plain" ? document.createTextNode(t.text) : el("span", `tok-${t.type}`, t.text));
    row.append(ln, code);
    return row;
}
export function mountTextPreview(host, data, opts) {
    let scroller = null, vlist = null;
    // 跳到的那一行：闪完以后留一道细边，不用自己数行号（找茬「打开」#9），跳到别处才换
    let targetLine = 0;
    let flashLine = 0, flashTimer = null, lastWrap = false, lastMode = "";
    let lastOpts = opts;
    // 自动换行只画前 WORD_WRAP_LINE_CAP 行：要跳的行在那后面时，这个文件这次不换行（不然停在开头、什么也不说）
    let jumpPastCap = false;
    const clearFlash = () => { if (flashTimer !== null) {
        clearTimeout(flashTimer);
        flashTimer = null;
    } };
    let markdownAbort;
    const disposeBody = () => {
        markdownAbort?.abort();
        markdownAbort = undefined;
        vlist?.dispose();
        vlist = null;
        scroller = null;
    };
    const draw = (o, forceRebuild) => {
        // 主人自己又切了换行开关：上次为了跳行临时关掉的不再算数
        if (o.wordWrap !== lastOpts.wordWrap)
            jumpPastCap = false;
        lastOpts = o;
        const note = jumpPastCap && o.wordWrap ? `要看的第 ${targetLine.toLocaleString()} 行在自动换行能显示的前 ${WORD_WRAP_LINE_CAP.toLocaleString()} 行之后，这次没有换行。` : "";
        o.setBanner([textPreviewBanner(data), note].filter(Boolean).join(" ") || null);
        if (data.isMarkdown && !data.plainFallback && o.mode === "rendered") {
            disposeBody();
            const box = el("div", o.animateSwap ? "md-scroll is-swap" : "md-scroll");
            markdownAbort = new AbortController();
            box.appendChild(buildMarkdownDocument({
                signal: markdownAbort.signal, filePath: o.path, text: data.rawText, resolveImageUrl: o.callbacks.resolveImageUrl, onOpenInternalFile: o.callbacks.onOpenInternalFile,
            }));
            host.replaceChildren(box);
            scroller = box;
            o.attachScroller(box);
            if (o.preserveScroll)
                box.scrollTop = o.savedScrollTop;
            o.setFooter(`Markdown · 渲染 · ${data.lines.length.toLocaleString()} 行`, `${formatBytes(data.size)} · 只读`);
            lastMode = o.mode;
            lastWrap = false;
            return;
        }
        const badge = data.plainFallback ? "纯文本" : data.isMarkdown ? "Markdown · 源码" : languageDisplayName(o.path);
        o.setFooter(`${badge} · ${data.lines.length.toLocaleString()} 行`, `${formatBytes(data.size)} · 只读`);
        const wrap = o.wordWrap && !data.plainFallback && !jumpPastCap;
        if (wrap) {
            disposeBody();
            const box = el("div", o.animateSwap ? "code-scroll is-wrapped is-swap" : "code-scroll is-wrapped");
            const cap = Math.min(data.lines.length, WORD_WRAP_LINE_CAP);
            const frag = document.createDocumentFragment();
            for (let i = 0; i < cap; i++)
                frag.appendChild(renderCodeLine(data.lines[i] ?? "", i, data.lang, data.lineStates, data.gutterDigits, flashLine, targetLine));
            if (data.lines.length > cap)
                frag.appendChild(el("div", "code-wrap-note", `自动换行模式最多渲染前 ${cap.toLocaleString()} 行，关闭换行可虚拟滚动全部 ${data.lines.length.toLocaleString()} 行。`));
            box.appendChild(frag);
            host.replaceChildren(box);
            scroller = box;
            o.attachScroller(box);
            if (o.preserveScroll)
                box.scrollTop = o.savedScrollTop;
            lastMode = o.mode;
            lastWrap = wrap;
            return;
        }
        if (forceRebuild || !vlist || !scroller || lastWrap !== wrap || lastMode !== o.mode) {
            disposeBody();
            const box = el("div", o.animateSwap ? "code-scroll is-swap" : "code-scroll");
            host.replaceChildren(box);
            scroller = box;
            o.attachScroller(box);
            vlist = new VirtualList({
                container: box, rowHeight: CODE_ROW_HEIGHT, overscan: 8,
                renderRow: (text, idx) => renderCodeLine(text, idx, data.lang, data.lineStates, data.gutterDigits, flashLine, targetLine),
            });
        }
        vlist.setItems(data.lines, o.preserveScroll);
        if (o.preserveScroll && scroller) {
            scroller.scrollTop = o.savedScrollTop;
            vlist.refresh();
        }
        lastMode = o.mode;
        lastWrap = wrap;
    };
    /** 换行模式下第 i 行（从 0 数）在滚动容器里的上下边 */
    const wrappedEdge = (box) => (i) => {
        const node = box.children[i];
        const top = node?.offsetTop ?? 0;
        return { top, bottom: top + (node?.offsetHeight ?? CODE_ROW_HEIGHT) };
    };
    draw(opts, true);
    return {
        update: (next) => draw(next, false),
        view: () => {
            const renderedMd = data.isMarkdown && !data.plainFallback && lastMode === "rendered";
            let lines;
            if (!renderedMd && scroller) {
                const viewH = scroller.clientHeight || 400;
                // 换行以后一行可能占好几行高，按固定行高估会报错行号
                lines = lastWrap
                    ? visibleRowsByOffset(Math.min(data.lines.length, WORD_WRAP_LINE_CAP), wrappedEdge(scroller), scroller.scrollTop, viewH)
                    : computeVisibleLines(scroller.scrollTop, viewH, CODE_ROW_HEIGHT, data.lines.length);
            }
            return { ...(lines ? { lines } : {}), totalLines: data.lines.length, mountedLines: vlist?.mountedRowCount() ?? 0 };
        },
        scrollToLine: (line) => {
            if (!scroller || !data.lines.length)
                return;
            const clamped = Math.max(1, Math.min(data.lines.length, Math.floor(line)));
            // 系统开了「减少动态效果」时不闪，直接留那道细边（以前闪的那层会一直挂着不清）
            clearFlash();
            targetLine = clamped;
            flashLine = reducedMotion() ? 0 : clamped;
            if (lastWrap && clamped > WORD_WRAP_LINE_CAP) {
                jumpPastCap = true;
                draw({ ...lastOpts, preserveScroll: false, animateSwap: false }, true);
            }
            const box = scroller;
            if (!box)
                return;
            box.querySelectorAll(".code-line.is-target, .code-line.is-flash").forEach((n) => n.classList.remove("is-target", "is-flash"));
            if (flashLine) {
                flashTimer = setTimeout(() => {
                    flashTimer = null;
                    flashLine = 0;
                    scroller?.querySelectorAll(".code-line.is-flash").forEach((n) => { n.classList.remove("is-flash"); n.classList.add("is-target"); });
                }, 620);
            }
            if (vlist) {
                box.scrollTop = computeLineScrollTop(clamped, data.lines.length, CODE_ROW_HEIGHT, box.clientHeight || 400);
                vlist.refresh();
                return;
            }
            // 换行模式：行都在页面上，直接给那一行打标记（以前只滚不标）
            const node = box.children[clamped - 1];
            if (!node)
                return;
            node.classList.add(flashLine ? "is-flash" : "is-target");
            box.scrollTop = Math.max(0, node.offsetTop - Math.floor((box.clientHeight || 400) * 0.35));
        },
        dispose: () => { clearFlash(); disposeBody(); },
    };
}
