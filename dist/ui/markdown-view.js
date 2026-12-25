/** 零依赖 Markdown DOM 渲染器（纯 createElement / createTextNode，零 innerHTML）。 */
import { createLimiter } from "../core/files-state.js";
import { computeLineStates, resolveFenceLanguage, tokenizeLine } from "../core/highlight.js";
import { anchorTarget, headingAnchor, parseMarkdown, resolveMdHref } from "../core/markdown.js";
import { el } from "./icons.js";
/** 一篇文档里同时最多读几张图 */
const IMAGE_CONCURRENCY = 4;
export function buildMarkdownDocument(opts) {
    const article = el("article", "md-doc");
    const headingIds = new Map();
    const anchorCounts = new Map();
    // 图片：同一张只读一次（文档里重复二十次的徽章以前读二十次），同时最多读 IMAGE_CONCURRENCY 张
    // （带上百张截图的文档以前一打开就是上百个调用、上百份 base64）。读到的地址在这份文档关掉时一起收回
    const limitImages = createLimiter(IMAGE_CONCURRENCY);
    const imageUrls = new Map();
    const imageUrl = (relPath) => {
        let pending = imageUrls.get(relPath);
        if (!pending) {
            pending = limitImages(() => {
                if (opts.signal.aborted)
                    throw new Error("aborted");
                return opts.resolveImageUrl(relPath);
            });
            imageUrls.set(relPath, pending);
            pending.then((url) => {
                const release = () => URL.revokeObjectURL(url);
                if (opts.signal.aborted)
                    release();
                else
                    opts.signal.addEventListener("abort", release, { once: true });
            }, () => { });
        }
        return pending;
    };
    const appendInlines = (parent, inlines) => {
        for (const node of inlines) {
            if (node.type === "text") {
                parent.appendChild(document.createTextNode(node.text));
                continue;
            }
            if (node.type === "code") {
                parent.appendChild(el("code", "md-inline-code mono", node.text));
                continue;
            }
            if (node.type === "strong" || node.type === "em" || node.type === "del") {
                const tag = el(node.type);
                appendInlines(tag, node.children);
                parent.appendChild(tag);
                continue;
            }
            if (node.type === "link") {
                const r = resolveMdHref(opts.filePath, node.href);
                if (r.kind === "external") {
                    const span = el("span", "md-ext-link");
                    if (r.url)
                        span.title = r.url;
                    appendInlines(span, node.children);
                    parent.appendChild(span);
                }
                else {
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "md-link";
                    btn.title = r.kind === "internal" ? (r.line ? `打开 ${r.path}:${r.line}` : `打开 ${r.path}`) : `#${r.id}`;
                    appendInlines(btn, node.children);
                    btn.addEventListener("click", () => {
                        if (r.kind === "internal")
                            opts.onOpenInternalFile(r.path, r.line);
                        else {
                            const target = headingIds.get(anchorTarget(r.id));
                            if (target)
                                target.scrollIntoView({ block: "start" });
                            else
                                btn.title = `#${r.id}（这篇文档里没有这个标题）`;
                        }
                    });
                    parent.appendChild(btn);
                }
                continue;
            }
            if (node.type !== "image")
                continue;
            const r = resolveMdHref(opts.filePath, node.src);
            if (r.kind === "internal") {
                const fig = el("span", "md-img-wrap");
                const img = document.createElement("img");
                img.className = "md-img";
                img.loading = "lazy";
                img.alt = node.alt;
                const failed = () => {
                    if (!opts.signal.aborted)
                        fig.replaceChildren(el("span", "md-ext-img mono", `[图片无法加载: ${r.path}]`));
                };
                img.addEventListener("error", failed, { once: true });
                void imageUrl(r.path).then((url) => {
                    if (!opts.signal.aborted)
                        img.src = url;
                }).catch(failed);
                fig.appendChild(img);
                parent.appendChild(fig);
            }
            else {
                const fb = el("span", "md-ext-img", `[图片: ${node.alt || node.src}]`);
                if (r.kind === "external" && r.url)
                    fb.title = r.url;
                parent.appendChild(fb);
            }
        }
    };
    const renderCode = (langLabel, lines) => {
        const wrap = el("div", "md-code-block");
        if (langLabel)
            wrap.appendChild(el("div", "md-code-lang mono", langLabel));
        const pre = el("pre", "md-pre mono");
        const code = el("code");
        const lang = resolveFenceLanguage(langLabel);
        const states = computeLineStates(lines, lang);
        for (let i = 0; i < lines.length; i++) {
            if (i > 0)
                code.appendChild(document.createTextNode("\n"));
            for (const tok of tokenizeLine(lines[i] ?? "", lang, (states[i] ?? 0))) {
                code.appendChild(tok.type === "plain" ? document.createTextNode(tok.text) : el("span", `tok-${tok.type}`, tok.text));
            }
        }
        pre.appendChild(code);
        wrap.appendChild(pre);
        return wrap;
    };
    const renderBlocks = (parent, list) => {
        for (const block of list) {
            if (block.type === "heading") {
                const h = el(`h${block.level}`, `md-h md-h${block.level}`);
                appendInlines(h, block.inlines);
                // 重名的标题后面带 -1、-2（和 GitHub 一样），各自都跳得到
                const anchor = headingAnchor(block.inlines, anchorCounts);
                if (anchor)
                    headingIds.set(anchor, h);
                parent.appendChild(h);
            }
            else if (block.type === "paragraph") {
                const p = el("p", "md-p");
                appendInlines(p, block.inlines);
                parent.appendChild(p);
            }
            else if (block.type === "hr") {
                parent.appendChild(el("hr", "md-hr"));
            }
            else if (block.type === "code") {
                parent.appendChild(renderCode(block.lang, block.lines));
            }
            else if (block.type === "blockquote") {
                const bq = el("blockquote", "md-quote");
                renderBlocks(bq, block.blocks);
                parent.appendChild(bq);
            }
            else if (block.type === "list") {
                const ul = el(block.ordered ? "ol" : "ul", "md-list");
                if (block.ordered && block.start !== 1)
                    ul.start = block.start;
                for (const item of block.items) {
                    const li = el("li", item.checked !== null ? "md-li is-task" : "md-li");
                    if (item.checked !== null) {
                        const box = el("span", `md-task-box${item.checked ? " is-checked" : ""}`, item.checked ? "✓" : "");
                        // 没有角色的 span 读屏软件不念它的标签
                        box.setAttribute("role", "img");
                        box.setAttribute("aria-label", item.checked ? "已完成" : "未完成");
                        li.appendChild(box);
                    }
                    const body = el("span", "md-li-body");
                    appendInlines(body, item.inlines);
                    li.appendChild(body);
                    if (item.children.length > 0)
                        renderBlocks(li, item.children);
                    ul.appendChild(li);
                }
                parent.appendChild(ul);
            }
            else if (block.type === "table") {
                const wrap = el("div", "md-table-wrap");
                const table = el("table", "md-table");
                const thead = el("thead");
                const htr = el("tr");
                block.headers.forEach((cell, ci) => {
                    const th = el("th");
                    if (block.aligns[ci])
                        th.style.textAlign = block.aligns[ci];
                    appendInlines(th, cell);
                    htr.appendChild(th);
                });
                thead.appendChild(htr);
                const tbody = el("tbody");
                for (const row of block.rows) {
                    const tr = el("tr");
                    row.forEach((cell, ci) => {
                        const td = el("td");
                        if (block.aligns[ci])
                            td.style.textAlign = block.aligns[ci];
                        appendInlines(td, cell);
                        tr.appendChild(td);
                    });
                    tbody.appendChild(tr);
                }
                table.append(thead, tbody);
                wrap.appendChild(table);
                parent.appendChild(wrap);
            }
        }
    };
    renderBlocks(article, parseMarkdown(opts.text));
    return article;
}
