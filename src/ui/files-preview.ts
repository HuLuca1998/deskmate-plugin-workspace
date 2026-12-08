import { buildImageContentUrl, prepareTextPreview } from "../core/files-state.ts";
import { formatApiError, formatBytes, isPreviewImage } from "../core/format.ts";
import { languageDisplayName, tokenizeLine, type LanguageId, type LineState } from "../core/highlight.ts";
import { isMarkdownFile } from "../core/markdown.ts";
import { computeLineScrollTop, computeVisibleLines } from "../core/open-follow.ts";
import { isNotFoundError, isNotGrantedError, isTooLargeError, type PluginContext } from "../sdk/deskmate.ts";
import { el, icon } from "./icons.ts";
import { buildMarkdownDocument } from "./markdown-view.ts";
import { buildStateView, type StateTone } from "./project-bar.ts";
import { VirtualList } from "./virtual-list.ts";

const CODE_ROW_HEIGHT = 20;
const WORD_WRAP_LINE_CAP = 4000;

export type MarkdownViewMode = "rendered" | "source";

export interface PreviewState {
  path: string;
  kind: "text" | "image" | "binary" | "too-large" | "missing" | "error";
  rawText?: string;
  lines?: string[];
  lineStates?: Uint8Array;
  lang?: LanguageId;
  gutterDigits?: number;
  isMarkdown?: boolean;
  plainFallback?: boolean;
  size?: number;
  truncated?: boolean;
  imageUrl?: string;
  errorText?: string;
}

export interface PreviewCallbacks {
  resolveImageUrl: (relPath: string) => string;
  onOpenInternalFile: (relPath: string, line?: number) => void;
  onScrollSettle: () => void;
  onUserInteract: () => void;
}

export async function fetchPreviewState(
  ctx: PluginContext,
  projectId: string,
  relPath: string,
  bustImageCache: boolean,
  signal?: AbortSignal,
): Promise<{ status: "ok" | "missing" | "unauthorized" | "aborted"; state?: PreviewState }> {
  if (signal?.aborted) return { status: "aborted" };
  if (isPreviewImage(relPath)) {
    const imageUrl = buildImageContentUrl(ctx.workspace.contentUrl(projectId, relPath), bustImageCache ? Date.now() : undefined);
    let size: number | undefined;
    try {
      const st = (await ctx.workspace.stat(projectId, [relPath]))[0];
      if (signal?.aborted) return { status: "aborted" };
      if (st && !("missing" in st)) size = st.size;
    } catch { /* 仅展示图片本体 */ }
    if (signal?.aborted) return { status: "aborted" };
    return { status: "ok", state: { path: relPath, kind: "image", imageUrl, ...(size !== undefined ? { size } : {}) } };
  }
  try {
    const res = await ctx.workspace.read(projectId, relPath);
    if (signal?.aborted) return { status: "aborted" };
    if (res.binary) return { status: "ok", state: { path: relPath, kind: "binary", size: res.size } };
    return {
      status: "ok",
      state: {
        path: relPath, kind: "text", rawText: res.text,
        ...prepareTextPreview(relPath, res.text, res.size),
        isMarkdown: isMarkdownFile(relPath), size: res.size, truncated: res.truncated,
      },
    };
  } catch (err) {
    if (signal?.aborted) return { status: "aborted" };
    if (isNotGrantedError(err)) return { status: "unauthorized" };
    if (isNotFoundError(err)) return { status: "missing", state: { path: relPath, kind: "missing" } };
    if (isTooLargeError(err)) return { status: "ok", state: { path: relPath, kind: "too-large" } };
    return { status: "ok", state: { path: relPath, kind: "error", errorText: formatApiError(err, "读取文件失败，请稍后重试。") } };
  }
}

/** 文件页预览面板：代码虚拟滚动高亮、行定位柔闪、零依赖 Markdown 渲染与图片预览。 */
export class FilesPreviewView {
  readonly rootEl: HTMLElement;
  private readonly bannerEl: HTMLElement;
  private readonly bodyEl: HTMLElement;
  private readonly footerEl: HTMLElement;
  private readonly callbacks: PreviewCallbacks;

  private scrollEl: HTMLElement | null = null;
  private codeVList: VirtualList<string> | null = null;
  private activePreview: PreviewState | null = null;
  private activeMdMode: MarkdownViewMode = "rendered";
  private flashLine = 0;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private progScrollUntil = 0;
  private readonly onScrollBound: () => void;

  constructor(callbacks: PreviewCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = el("section", "preview-pane");
    this.rootEl.setAttribute("aria-label", "文件预览");
    this.bannerEl = el("div", "warn-strip");
    this.bannerEl.hidden = true;
    this.bodyEl = el("div", "preview-body");
    this.footerEl = el("footer", "preview-footer");
    this.footerEl.hidden = true;
    this.rootEl.append(this.bannerEl, this.bodyEl, this.footerEl);

    const markUser = () => this.callbacks.onUserInteract();
    this.bodyEl.addEventListener("pointerdown", markUser, { passive: true });
    this.bodyEl.addEventListener("wheel", markUser, { passive: true });
    this.bodyEl.addEventListener("keydown", markUser);
    this.onScrollBound = () => {
      if (performance.now() > this.progScrollUntil) this.callbacks.onUserInteract();
      this.callbacks.onScrollSettle();
    };
  }

  getScrollTop(): number { return this.scrollEl?.scrollTop ?? 0; }
  mountedLineCount(): number { return this.codeVList?.mountedRowCount() ?? 0; }

  getVisibleLines(): [number, number] | undefined {
    const p = this.activePreview;
    if (!p || p.kind !== "text" || !p.lines?.length || !this.scrollEl) return undefined;
    if (p.isMarkdown && !p.plainFallback && this.activeMdMode === "rendered") return undefined;
    return computeVisibleLines(this.scrollEl.scrollTop, this.scrollEl.clientHeight || 400, CODE_ROW_HEIGHT, p.lines.length);
  }

  /** 滚到指定 1-based 行（居中偏上）并柔闪一次。 */
  scrollToLine(line: number): void {
    const p = this.activePreview;
    if (!p || p.kind !== "text" || !p.lines?.length || !this.scrollEl) return;
    const clamped = Math.max(1, Math.min(p.lines.length, Math.floor(line)));
    if (this.flashTimer !== null) clearTimeout(this.flashTimer);
    this.flashTimer = null;
    this.flashLine = clamped;
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      this.flashTimer = setTimeout(() => {
        this.flashTimer = null; this.flashLine = 0;
        this.scrollEl?.querySelectorAll(".code-line.is-flash").forEach((n) => n.classList.remove("is-flash"));
      }, 620);
    }
    this.progScrollUntil = performance.now() + 260;
    if (this.codeVList) {
      this.scrollEl.scrollTop = computeLineScrollTop(clamped, p.lines.length, CODE_ROW_HEIGHT, this.scrollEl.clientHeight || 400);
      this.codeVList.refresh();
    } else {
      const node = this.scrollEl.children[clamped - 1] as HTMLElement | undefined;
      if (node) this.scrollEl.scrollTop = Math.max(0, node.offsetTop - Math.floor((this.scrollEl.clientHeight || 400) * 0.35));
    }
    this.callbacks.onScrollSettle();
  }

  dispose(): void {
    if (this.flashTimer !== null) clearTimeout(this.flashTimer);
    this.disposeScroll();
  }

  private attachScroller(scroller: HTMLElement): void {
    if (this.scrollEl === scroller) return;
    this.scrollEl?.removeEventListener("scroll", this.onScrollBound);
    this.scrollEl = scroller;
    scroller.addEventListener("scroll", this.onScrollBound, { passive: true });
  }

  private disposeScroll(): void {
    this.scrollEl?.removeEventListener("scroll", this.onScrollBound);
    this.scrollEl = null;
    this.codeVList?.dispose();
    this.codeVList = null;
  }

  render(
    preview: PreviewState | null,
    opts: { wordWrap: boolean; mdMode: MarkdownViewMode; preserveScroll: boolean; savedScrollTop?: number; animateSwap?: boolean },
  ): void {
    const prevPath = this.activePreview?.path;
    const prevKind = this.activePreview?.kind;
    this.activePreview = preview;
    this.activeMdMode = opts.mdMode;
    if (!opts.preserveScroll) this.flashLine = 0;

    if (!preview) {
      this.disposeScroll(); this.bannerEl.hidden = true; this.footerEl.hidden = true;
      this.bodyEl.replaceChildren(buildStateView({ iconName: "file-code", title: "选择文件开始预览", desc: "点击文件树中的文件，或在对话里点文件链接直接打开。" }));
      return;
    }

    if (preview.kind === "text" && (preview.truncated || preview.plainFallback)) {
      this.bannerEl.hidden = false;
      this.bannerEl.replaceChildren(icon("alert", "ic-xs"), el("span", "",
        preview.plainFallback ? "文件超过 2 MiB 或 5 万行，已退回虚拟纯文本以保持流畅。" : `文件较大（${formatBytes(preview.size ?? 0)}），仅展示前段内容。`));
    } else {
      this.bannerEl.hidden = true;
    }

    if (preview.kind === "image" && preview.imageUrl) { this.renderImage(preview); return; }
    if (preview.kind !== "text") { this.renderNonTextCard(preview); return; }
    if (preview.isMarkdown && !preview.plainFallback && opts.mdMode === "rendered") {
      this.renderMarkdown(preview, opts.preserveScroll, opts.savedScrollTop ?? 0, opts.animateSwap);
      return;
    }
    const reuse = !opts.wordWrap && this.codeVList !== null && this.scrollEl !== null && prevKind === "text";
    this.renderCode(preview, opts.wordWrap, opts.preserveScroll, opts.savedScrollTop ?? 0, reuse, Boolean(opts.animateSwap && prevPath !== preview.path));
  }

  private renderMarkdown(preview: PreviewState, preserveScroll: boolean, savedScrollTop: number, animateSwap?: boolean): void {
    this.disposeScroll();
    const scroller = el("div", animateSwap ? "md-scroll is-swap" : "md-scroll");
    scroller.appendChild(buildMarkdownDocument({
      filePath: preview.path, text: preview.rawText ?? (preview.lines ?? []).join("\n"),
      resolveImageUrl: this.callbacks.resolveImageUrl, onOpenInternalFile: this.callbacks.onOpenInternalFile,
    }));
    this.bodyEl.replaceChildren(scroller);
    this.attachScroller(scroller);
    if (preserveScroll) { this.progScrollUntil = performance.now() + 120; scroller.scrollTop = savedScrollTop; }
    this.footerEl.hidden = false;
    this.footerEl.replaceChildren(
      el("span", "mono", `Markdown · 渲染 · ${(preview.lines?.length ?? 0).toLocaleString()} 行`),
      el("span", "mono", `${formatBytes(preview.size ?? 0)} · 只读`),
    );
  }

  private renderImage(preview: PreviewState): void {
    this.disposeScroll();
    const stageWrap = el("div", "img-stage");
    const frame = el("div", "img-frame");
    const img = document.createElement("img");
    img.src = preview.imageUrl ?? ""; img.alt = preview.path; img.className = "img-preview";
    const metaEl = el("div", "img-caption mono", preview.size !== undefined ? formatBytes(preview.size) : "加载中…");
    img.addEventListener("load", () => {
      const dims = `${img.naturalWidth} × ${img.naturalHeight} px`;
      metaEl.textContent = preview.size !== undefined ? `${dims} · ${formatBytes(preview.size)}` : dims;
    });
    img.addEventListener("error", () => { metaEl.textContent = "图片无法加载"; });
    frame.append(img); stageWrap.append(frame, metaEl);
    this.bodyEl.replaceChildren(stageWrap);
    this.footerEl.hidden = false;
    this.footerEl.replaceChildren(el("span", "mono footer-path", preview.path), el("span", "mono", "图片 · 只读"));
  }

  private renderNonTextCard(preview: PreviewState): void {
    this.disposeScroll(); this.footerEl.hidden = true;
    const map: Record<string, { iconName: "file" | "alert"; tone: StateTone; title: string; desc: string; meta?: string }> = {
      binary: { iconName: "file", tone: "neutral", title: "二进制文件，无法内联预览", desc: "包含非文本字节，只读预览跳过内容传输以节省内存。", meta: `${preview.path} · ${formatBytes(preview.size ?? 0)}` },
      "too-large": { iconName: "alert", tone: "warn", title: "文件过大，超出预览上限", desc: "超出只读接口允许的单次读取体积，暂不内联展开。", meta: preview.path },
      missing: { iconName: "file", tone: "warn", title: `没有这个文件：${preview.path}`, desc: "磁盘上找不到该路径，文件树已停在最近的祖先目录。" },
      error: { iconName: "alert", tone: "danger", title: "读取文件失败", desc: preview.errorText ?? "请稍后刷新重试。", meta: preview.path },
    };
    this.bodyEl.replaceChildren(buildStateView(map[preview.kind] ?? map.error!));
  }

  private renderLineNode(text: string, idx: number, lang: LanguageId, states: Uint8Array, digits: number): HTMLElement {
    const row = el("div", this.flashLine === idx + 1 ? "code-line is-flash" : "code-line");
    const ln = el("span", "code-ln mono", String(idx + 1));
    ln.style.width = `${Math.max(34, digits * 7.5 + 16)}px`;
    const code = el("span", "code-txt mono");
    const tokens = tokenizeLine(text, lang, (states[idx] ?? 0) as LineState);
    if (tokens.length === 0) code.textContent = " ";
    else for (const tok of tokens) code.appendChild(tok.type === "plain" ? document.createTextNode(tok.text) : el("span", `tok-${tok.type}`, tok.text));
    row.append(ln, code);
    return row;
  }

  private renderCode(preview: PreviewState, wordWrap: boolean, preserveScroll: boolean, savedScrollTop: number, reuseExisting: boolean, animateSwap: boolean): void {
    const lines = preview.lines ?? [];
    const lang = preview.lang ?? "plain";
    const states = preview.lineStates ?? new Uint8Array(lines.length);
    const digits = preview.gutterDigits ?? String(Math.max(1, lines.length)).length;
    const badge = preview.plainFallback ? "纯文本" : preview.isMarkdown ? "Markdown · 源码" : languageDisplayName(preview.path);
    this.footerEl.hidden = false;
    this.footerEl.replaceChildren(el("span", "mono", `${badge} · ${lines.length.toLocaleString()} 行`), el("span", "mono", `${formatBytes(preview.size ?? 0)} · 只读`));

    const effectiveWrap = wordWrap && !preview.plainFallback;
    if (effectiveWrap) {
      this.disposeScroll();
      const box = el("div", animateSwap ? "code-scroll is-wrapped is-swap" : "code-scroll is-wrapped");
      const cap = Math.min(lines.length, WORD_WRAP_LINE_CAP);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < cap; i++) frag.appendChild(this.renderLineNode(lines[i] ?? "", i, lang, states, digits));
      if (lines.length > cap) frag.appendChild(el("div", "code-wrap-note", `自动换行模式最多渲染前 ${cap.toLocaleString()} 行，关闭换行可虚拟滚动全部 ${lines.length.toLocaleString()} 行。`));
      box.appendChild(frag); this.bodyEl.replaceChildren(box); this.attachScroller(box);
      if (preserveScroll) { this.progScrollUntil = performance.now() + 120; box.scrollTop = savedScrollTop; }
      return;
    }

    if (!reuseExisting || !this.scrollEl || !this.codeVList) {
      this.disposeScroll();
      const scroller = el("div", animateSwap ? "code-scroll is-swap" : "code-scroll");
      this.bodyEl.replaceChildren(scroller); this.attachScroller(scroller);
      this.codeVList = new VirtualList<string>({
        container: scroller, rowHeight: CODE_ROW_HEIGHT, overscan: 8,
        renderRow: (text, idx) => this.renderLineNode(
          text, idx, this.activePreview?.lang ?? "plain", this.activePreview?.lineStates ?? new Uint8Array(0),
          this.activePreview?.gutterDigits ?? String(Math.max(1, this.activePreview?.lines?.length ?? 1)).length,
        ),
      });
    }
    this.progScrollUntil = performance.now() + 120;
    this.codeVList.setItems(lines, preserveScroll);
    if (preserveScroll && this.scrollEl) { this.scrollEl.scrollTop = savedScrollTop; this.codeVList.refresh(); }
  }
}
