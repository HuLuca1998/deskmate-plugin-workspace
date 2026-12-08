import { buildConflictDiff, buildUntrackedDiff, type ParsedDiff, parseUnifiedDiff } from "../core/diff.ts";
import { buildImageContentUrl, prepareTextPreview, type PreparedTextPreview } from "../core/files-state.ts";
import { fileExt, formatApiError, formatBytes, isPreviewImage } from "../core/format.ts";
import type { ClassifiedGitStatus } from "../core/git-status.ts";
import { sectionLabel } from "../core/git-view.ts";
import { languageDisplayName, tokenizeLine, type LanguageId, type LineState } from "../core/highlight.ts";
import { isMarkdownFile } from "../core/markdown.ts";
import { computeLineScrollTop, computeVisibleLines, pickGitDiffForPath } from "../core/open-follow.ts";
import { isNotFoundError, isNotGrantedError, isTooLargeError, type PluginContext } from "../sdk/deskmate.ts";
import { DIFF_ROW_HEIGHT, renderDiffRowEl } from "./git-detail.ts";
import { el, icon, type IconName } from "./icons.ts";
import { buildMarkdownDocument } from "./markdown-view.ts";
import { buildStateView, type StateTone } from "./project-bar.ts";
import { VirtualList } from "./virtual-list.ts";

const CODE_ROW_HEIGHT = 20;
const WORD_WRAP_LINE_CAP = 4000;

export type MarkdownViewMode = "rendered" | "source";
export type FileViewTab = "content" | "diff";

export interface PreviewLoadIO {
  ctx: PluginContext;
  projectId: string;
  path: string;
  bustImageCache: boolean;
  signal?: AbortSignal;
}

export interface PreviewMountOpts {
  path: string;
  mode: string;
  wordWrap: boolean;
  preserveScroll: boolean;
  savedScrollTop: number;
  animateSwap: boolean;
  callbacks: PreviewCallbacks;
  attachScroller: (el: HTMLElement) => void;
  setBanner: (text: string | null) => void;
  setFooter: (left: string, right: string) => void;
}

export interface PreviewHandle {
  update?: (opts: PreviewMountOpts) => void;
  view?: () => { lines?: [number, number]; totalLines?: number; mountedLines?: number };
  scrollToLine?: (line: number) => void;
  dispose: () => void;
}

export interface Previewer<T = unknown> {
  id: string;
  match: (path: string) => boolean;
  icon: IconName;
  label: (path: string, data?: T) => string;
  modes?: readonly string[];
  load: (io: PreviewLoadIO) => Promise<LoadedPreview<T>>;
  mount: (host: HTMLElement, data: T, opts: PreviewMountOpts) => PreviewHandle;
}

export interface InfoData {
  reason: "binary" | "too-large" | "missing" | "error";
  path: string;
  size?: number;
  mtimeMs?: number;
  errorText?: string;
}

export type LoadedPreview<T = unknown> =
  | { status: "ok"; previewer: Previewer<T>; data: T; path: string }
  | { status: "info"; data: InfoData; path: string }
  | { status: "unauthorized" | "aborted" };

export interface PreviewCallbacks {
  resolveImageUrl: (relPath: string) => string;
  onOpenInternalFile: (relPath: string, line?: number) => void;
  onScrollSettle: () => void;
  onUserInteract: () => void;
}

interface TextData extends PreparedTextPreview {
  rawText: string;
  size: number;
  truncated: boolean;
  isMarkdown: boolean;
}

interface ImageData { imageUrl: string; size?: number; mtimeMs?: number; }

async function readStatMeta(io: PreviewLoadIO): Promise<{ size?: number; mtimeMs?: number }> {
  try {
    const st = (await io.ctx.workspace.stat(io.projectId, [io.path]))[0];
    if (st && !("missing" in st)) return { size: st.size, mtimeMs: st.mtimeMs };
  } catch { /* 可选元信息 */ }
  return {};
}

async function loadTextCommon(io: PreviewLoadIO, previewer: Previewer<TextData>, isMd: boolean): Promise<LoadedPreview<TextData>> {
  if (io.signal?.aborted) return { status: "aborted" };
  try {
    const res = await io.ctx.workspace.read(io.projectId, io.path);
    if (io.signal?.aborted) return { status: "aborted" };
    if (res.binary) {
      const meta = await readStatMeta(io);
      return { status: "info", path: io.path, data: { reason: "binary", path: io.path, size: res.size, ...meta } };
    }
    return {
      status: "ok", previewer, path: io.path,
      data: { rawText: res.text, ...prepareTextPreview(io.path, res.text, res.size), size: res.size, truncated: res.truncated, isMarkdown: isMd },
    };
  } catch (err) {
    if (io.signal?.aborted) return { status: "aborted" };
    if (isNotGrantedError(err)) return { status: "unauthorized" };
    if (isNotFoundError(err)) return { status: "info", path: io.path, data: { reason: "missing", path: io.path } };
    if (isTooLargeError(err)) {
      const meta = await readStatMeta(io);
      return { status: "info", path: io.path, data: { reason: "too-large", path: io.path, ...meta } };
    }
    return { status: "info", path: io.path, data: { reason: "error", path: io.path, errorText: formatApiError(err, "读取文件失败，请稍后重试。") } };
  }
}

function renderCodeLine(text: string, idx: number, lang: LanguageId, states: Uint8Array, digits: number, flashLine: number): HTMLElement {
  const row = el("div", flashLine === idx + 1 ? "code-line is-flash" : "code-line");
  const ln = el("span", "code-ln mono", String(idx + 1));
  ln.style.width = `${Math.max(34, digits * 7.5 + 16)}px`;
  const code = el("span", "code-txt mono");
  const tokens = tokenizeLine(text, lang, (states[idx] ?? 0) as LineState);
  if (tokens.length === 0) code.textContent = " ";
  else for (const tok of tokens) code.appendChild(tok.type === "plain" ? document.createTextNode(tok.text) : el("span", `tok-${tok.type}`, tok.text));
  row.append(ln, code);
  return row;
}

function mountCodeOrMarkdown(host: HTMLElement, data: TextData, opts: PreviewMountOpts): PreviewHandle {
  let scroller: HTMLElement | null = null;
  let vlist: VirtualList<string> | null = null;
  let flashLine = 0;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWrap = false;
  let lastMode = "";

  const clearFlash = () => { if (flashTimer !== null) { clearTimeout(flashTimer); flashTimer = null; } };
  const disposeBody = () => { vlist?.dispose(); vlist = null; scroller = null; };

  const draw = (o: PreviewMountOpts, forceRebuild: boolean) => {
    o.setBanner(data.plainFallback
      ? "文件超过 2 MiB 或 5 万行，已退回虚拟纯文本以保持流畅。"
      : data.truncated ? `文件较大（${formatBytes(data.size)}），仅展示前段内容。` : null);

    const renderedMd = data.isMarkdown && !data.plainFallback && o.mode === "rendered";
    if (renderedMd) {
      disposeBody();
      const box = el("div", o.animateSwap ? "md-scroll is-swap" : "md-scroll");
      box.appendChild(buildMarkdownDocument({
        filePath: o.path, text: data.rawText,
        resolveImageUrl: o.callbacks.resolveImageUrl, onOpenInternalFile: o.callbacks.onOpenInternalFile,
      }));
      host.replaceChildren(box); scroller = box; o.attachScroller(box);
      if (o.preserveScroll) box.scrollTop = o.savedScrollTop;
      o.setFooter(`Markdown · 渲染 · ${data.lines.length.toLocaleString()} 行`, `${formatBytes(data.size)} · 只读`);
      lastMode = o.mode; lastWrap = o.wordWrap;
      return;
    }

    const badge = data.plainFallback ? "纯文本" : data.isMarkdown ? "Markdown · 源码" : languageDisplayName(o.path);
    o.setFooter(`${badge} · ${data.lines.length.toLocaleString()} 行`, `${formatBytes(data.size)} · 只读`);
    const effectiveWrap = o.wordWrap && !data.plainFallback;
    if (effectiveWrap) {
      disposeBody();
      const box = el("div", o.animateSwap ? "code-scroll is-wrapped is-swap" : "code-scroll is-wrapped");
      const cap = Math.min(data.lines.length, WORD_WRAP_LINE_CAP);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < cap; i++) frag.appendChild(renderCodeLine(data.lines[i] ?? "", i, data.lang, data.lineStates, data.gutterDigits, flashLine));
      if (data.lines.length > cap) frag.appendChild(el("div", "code-wrap-note", `自动换行模式最多渲染前 ${cap.toLocaleString()} 行，关闭换行可虚拟滚动全部 ${data.lines.length.toLocaleString()} 行。`));
      box.appendChild(frag); host.replaceChildren(box); scroller = box; o.attachScroller(box);
      if (o.preserveScroll) box.scrollTop = o.savedScrollTop;
      lastMode = o.mode; lastWrap = o.wordWrap;
      return;
    }

    if (forceRebuild || !vlist || !scroller || lastWrap !== effectiveWrap || lastMode !== o.mode) {
      disposeBody();
      const box = el("div", o.animateSwap ? "code-scroll is-swap" : "code-scroll");
      host.replaceChildren(box); scroller = box; o.attachScroller(box);
      vlist = new VirtualList<string>({
        container: box, rowHeight: CODE_ROW_HEIGHT, overscan: 8,
        renderRow: (text, idx) => renderCodeLine(text, idx, data.lang, data.lineStates, data.gutterDigits, flashLine),
      });
    }
    vlist.setItems(data.lines, o.preserveScroll);
    if (o.preserveScroll && scroller) { scroller.scrollTop = o.savedScrollTop; vlist.refresh(); }
    lastMode = o.mode; lastWrap = effectiveWrap;
  };

  draw(opts, true);
  return {
    update: (next) => draw(next, false),
    view: () => {
      const renderedMd = data.isMarkdown && !data.plainFallback && lastMode === "rendered";
      const lines = !renderedMd && scroller
        ? computeVisibleLines(scroller.scrollTop, scroller.clientHeight || 400, CODE_ROW_HEIGHT, data.lines.length)
        : undefined;
      return { ...(lines ? { lines } : {}), totalLines: data.lines.length, mountedLines: vlist?.mountedRowCount() ?? 0 };
    },
    scrollToLine: (line) => {
      if (!scroller || !data.lines.length) return;
      const clamped = Math.max(1, Math.min(data.lines.length, Math.floor(line)));
      clearFlash(); flashLine = clamped;
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        flashTimer = setTimeout(() => {
          flashTimer = null; flashLine = 0;
          scroller?.querySelectorAll(".code-line.is-flash").forEach((n) => n.classList.remove("is-flash"));
        }, 620);
      }
      if (vlist) {
        scroller.scrollTop = computeLineScrollTop(clamped, data.lines.length, CODE_ROW_HEIGHT, scroller.clientHeight || 400);
        vlist.refresh();
      } else {
        const node = scroller.children[clamped - 1] as HTMLElement | undefined;
        if (node) scroller.scrollTop = Math.max(0, node.offsetTop - Math.floor((scroller.clientHeight || 400) * 0.35));
      }
    },
    dispose: () => { clearFlash(); disposeBody(); },
  };
}

/** 兜底信息卡预览器：统一承载二进制 / 过大 / 缺失 / 出错，展示类型、大小与修改时间。 */
export const infoPreviewer: Previewer<InfoData> = {
  id: "info",
  match: () => false,
  icon: "file",
  label: (p) => fileExt(p).slice(1).toUpperCase() || "文件",
  load: async (io) => ({ status: "info", path: io.path, data: { reason: "error", path: io.path } }),
  mount: (host, data, opts) => {
    opts.setBanner(null);
    opts.setFooter("", "");
    const ext = fileExt(data.path);
    const typeLabel = data.reason === "binary" ? (ext ? `二进制文件 (${ext})` : "二进制文件") : languageDisplayName(data.path);
    const spec: Record<InfoData["reason"], { iconName: "file" | "alert"; tone: StateTone; title: string; desc: string }> = {
      binary: { iconName: "file", tone: "neutral", title: "二进制文件，无法内联预览", desc: "包含非文本字节，只读预览跳过内容传输以节省内存。" },
      "too-large": { iconName: "alert", tone: "warn", title: "文件过大，超出预览上限", desc: "超出只读接口允许的单次读取体积，暂不内联展开。" },
      missing: { iconName: "file", tone: "warn", title: `没有这个文件：${data.path}`, desc: "磁盘上找不到该路径，文件树已停在最近的祖先目录。" },
      error: { iconName: "alert", tone: "danger", title: "读取文件失败", desc: data.errorText ?? "请稍后刷新重试。" },
    };
    const rows: [string, string][] = [["类型", typeLabel]];
    if (data.size !== undefined) rows.push(["大小", formatBytes(data.size)]);
    if (data.mtimeMs) rows.push(["修改时间", new Date(data.mtimeMs).toLocaleString()]);
    const dl = el("dl", "info-meta-grid");
    for (const [k, v] of rows) dl.append(el("dt", "", k), el("dd", "mono", v));
    host.replaceChildren(buildStateView({
      ...spec[data.reason],
      ...(data.reason !== "missing" ? { meta: data.path, extra: [dl] } : {}),
    }));
    return { dispose: () => {} };
  },
};

const imagePreviewer: Previewer<ImageData> = {
  id: "image",
  match: isPreviewImage,
  icon: "file-image",
  label: (p) => `${fileExt(p).slice(1).toUpperCase() || "图片"}`,
  load: async (io) => {
    if (io.signal?.aborted) return { status: "aborted" };
    const imageUrl = buildImageContentUrl(io.ctx.workspace.contentUrl(io.projectId, io.path), io.bustImageCache ? Date.now() : undefined);
    const meta = await readStatMeta(io);
    if (io.signal?.aborted) return { status: "aborted" };
    return { status: "ok", previewer: imagePreviewer, path: io.path, data: { imageUrl, ...meta } };
  },
  mount: (host, data, opts) => {
    opts.setBanner(null);
    const stageWrap = el("div", opts.animateSwap ? "img-stage is-swap" : "img-stage");
    const frame = el("div", "img-frame");
    const img = document.createElement("img");
    img.src = data.imageUrl; img.alt = opts.path; img.className = "img-preview";
    const metaEl = el("div", "img-caption mono", data.size !== undefined ? formatBytes(data.size) : "加载中…");
    img.addEventListener("load", () => {
      const dims = `${img.naturalWidth} × ${img.naturalHeight} px`;
      const parts = [dims];
      if (data.size !== undefined) parts.push(formatBytes(data.size));
      if (data.mtimeMs) parts.push(new Date(data.mtimeMs).toLocaleDateString());
      metaEl.textContent = parts.join(" · ");
      opts.setFooter(`${imagePreviewer.label(opts.path)} · ${dims}`, `${data.size !== undefined ? `${formatBytes(data.size)} · ` : ""}只读`);
    });
    img.addEventListener("error", () => { metaEl.textContent = "图片无法加载"; });
    frame.append(img); stageWrap.append(frame, metaEl);
    host.replaceChildren(stageWrap);
    opts.setFooter(opts.path, "图片 · 只读");
    return { dispose: () => {} };
  },
};

const csvPreviewer: Previewer<{ text: string; size: number; truncated: boolean }> = {
  id: "csv",
  match: (p) => /\.(csv|tsv)$/i.test(p),
  icon: "file-code",
  label: (p) => (fileExt(p) === ".tsv" ? "TSV 表格" : "CSV 表格"),
  load: async (io) => {
    if (io.signal?.aborted) return { status: "aborted" };
    try {
      const res = await io.ctx.workspace.read(io.projectId, io.path);
      if (io.signal?.aborted) return { status: "aborted" };
      if (res.binary) return { status: "info", path: io.path, data: { reason: "binary", path: io.path, size: res.size } };
      return { status: "ok", previewer: csvPreviewer, path: io.path, data: { text: res.text, size: res.size, truncated: res.truncated } };
    } catch (err) {
      if (io.signal?.aborted) return { status: "aborted" };
      if (isNotGrantedError(err)) return { status: "unauthorized" };
      if (isNotFoundError(err)) return { status: "info", path: io.path, data: { reason: "missing", path: io.path } };
      if (isTooLargeError(err)) return { status: "info", path: io.path, data: { reason: "too-large", path: io.path, ...(await readStatMeta(io)) } };
      return { status: "info", path: io.path, data: { reason: "error", path: io.path, errorText: formatApiError(err) } };
    }
  },
  mount: (host, data, opts) => {
    let disposed = false;
    opts.setBanner(data.truncated ? `文件较大（${formatBytes(data.size)}），仅展示前段内容。` : null);
    host.replaceChildren(buildStateView({ iconName: "file-code", title: "正在解析表格…", loading: true }));
    void import("./preview-csv.ts").then(({ mountCsvTable }) => {
      if (disposed) return;
      const mounted = mountCsvTable(host, opts.path, data.text, opts.animateSwap);
      opts.attachScroller(mounted.scroller);
      opts.setFooter(mounted.footerLeft, `${formatBytes(data.size)} · 只读`);
    }).catch(() => {
      if (!disposed) host.replaceChildren(buildStateView({ iconName: "alert", tone: "danger", title: "表格预览器加载失败" }));
    });
    return { dispose: () => { disposed = true; } };
  },
};

const markdownPreviewer: Previewer<TextData> = {
  id: "markdown",
  match: isMarkdownFile,
  icon: "book-open",
  label: () => "Markdown",
  modes: ["rendered", "source"],
  load: (io) => loadTextCommon(io, markdownPreviewer, true),
  mount: mountCodeOrMarkdown,
};

const codePreviewer: Previewer<TextData> = {
  id: "code",
  match: () => true,
  icon: "file-code",
  label: (p) => languageDisplayName(p),
  load: (io) => loadTextCommon(io, codePreviewer, false),
  mount: mountCodeOrMarkdown,
};

/** 预览器登记表：新增一种文件类型 = 加一个实现 + 数组里加一行。 */
export const PREVIEWERS: readonly Previewer<any>[] = [
  imagePreviewer,
  csvPreviewer,
  markdownPreviewer,
  codePreviewer,
];

export function resolvePreviewer(path: string): Previewer<any> {
  return PREVIEWERS.find((p) => p.match(path)) ?? codePreviewer;
}

export async function loadPreview(io: PreviewLoadIO): Promise<LoadedPreview> {
  return resolvePreviewer(io.path).load(io);
}

/** 预览容器控制器：统一管理当前预览器生命周期与「内容 / Git 改动」两段视图。 */
export class FilesPreviewView {
  readonly rootEl: HTMLElement;
  private readonly bannerEl = el("div", "warn-strip");
  private readonly bodyEl = el("div", "preview-body");
  private readonly footerEl = el("footer", "preview-footer");
  private readonly callbacks: PreviewCallbacks;

  private scrollEl: HTMLElement | null = null;
  private activeHandle: PreviewHandle | null = null;
  private diffVList: VirtualList<import("../core/diff.ts").DiffRow> | null = null;
  private activeLoaded: LoadedPreview | null = null;
  private activePath: string | null = null;
  private progScrollUntil = 0;
  private readonly onScrollBound: () => void;

  constructor(callbacks: PreviewCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = el("section", "preview-pane");
    this.rootEl.setAttribute("aria-label", "文件预览");
    this.bannerEl.hidden = true;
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
  getVisibleLines(): [number, number] | undefined { return this.activeHandle?.view?.().lines; }
  getMetrics(): { totalLines: number; mountedLines: number } {
    const v = this.activeHandle?.view?.();
    return { totalLines: v?.totalLines ?? 0, mountedLines: v?.mountedLines ?? 0 };
  }

  scrollToLine(line: number): void {
    this.progScrollUntil = performance.now() + 260;
    this.activeHandle?.scrollToLine?.(line);
    this.callbacks.onScrollSettle();
  }

  dispose(): void { this.clearActive(); }

  private attachScroller(scroller: HTMLElement): void {
    if (this.scrollEl === scroller) return;
    this.scrollEl?.removeEventListener("scroll", this.onScrollBound);
    this.scrollEl = scroller;
    scroller.addEventListener("scroll", this.onScrollBound, { passive: true });
  }

  private clearActive(): void {
    this.activeHandle?.dispose(); this.activeHandle = null;
    this.diffVList?.dispose(); this.diffVList = null;
    this.scrollEl?.removeEventListener("scroll", this.onScrollBound);
    this.scrollEl = null;
  }

  private setBanner = (text: string | null) => {
    this.bannerEl.hidden = !text;
    if (text) this.bannerEl.replaceChildren(icon("alert", "ic-xs"), el("span", "", text));
  };

  private setFooter = (left: string, right: string) => {
    this.footerEl.hidden = !left && !right;
    if (!this.footerEl.hidden) {
      this.footerEl.replaceChildren(el("span", "mono footer-path", left), el("span", "mono", right));
    }
  };

  renderEmpty(): void {
    this.clearActive(); this.activeLoaded = null; this.activePath = null;
    this.setBanner(null); this.setFooter("", "");
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "file-code", title: "选择文件开始预览", desc: "点击文件树中的文件，或在对话里点文件链接直接打开。",
    }));
  }

  renderContent(
    loaded: LoadedPreview | null,
    opts: { mode: string; wordWrap: boolean; preserveScroll: boolean; savedScrollTop?: number; animateSwap?: boolean },
  ): void {
    if (!loaded || (loaded.status !== "ok" && loaded.status !== "info")) { this.renderEmpty(); return; }
    const sameLoaded = loaded === this.activeLoaded && this.activeHandle !== null && this.diffVList === null;
    const mountOpts: PreviewMountOpts = {
      path: loaded.path, mode: opts.mode, wordWrap: opts.wordWrap,
      preserveScroll: opts.preserveScroll, savedScrollTop: opts.savedScrollTop ?? 0,
      animateSwap: Boolean(opts.animateSwap && this.activePath !== loaded.path),
      callbacks: this.callbacks, attachScroller: (s) => this.attachScroller(s),
      setBanner: this.setBanner, setFooter: this.setFooter,
    };
    this.progScrollUntil = performance.now() + 120;
    if (sameLoaded && this.activeHandle?.update) { this.activeHandle.update(mountOpts); return; }
    this.clearActive();
    this.activeLoaded = loaded;
    this.activePath = loaded.path;
    this.activeHandle = loaded.status === "info"
      ? infoPreviewer.mount(this.bodyEl, loaded.data, mountOpts)
      : loaded.previewer.mount(this.bodyEl, loaded.data, mountOpts);
  }

  /** 在当前文件预览区直接渲染「Git 改动」视图（复用 Git 页同款虚拟行内 Diff）。 */
  async renderGitDiff(
    ctx: PluginContext, projectId: string, relPath: string, gitStatus: ClassifiedGitStatus, signal?: AbortSignal,
  ): Promise<void> {
    this.clearActive();
    this.setBanner(null);
    const target = pickGitDiffForPath(gitStatus, relPath);
    if (!target) {
      this.setFooter(relPath, "Git 改动 · 无差异");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "git-diff", title: "这个文件现在没有未提交的改动",
        desc: "工作区与暂存区均未检测到该文件的差异。", meta: relPath,
      }));
      return;
    }
    try {
      let parsed: ParsedDiff;
      let truncated = false;
      if (target.section === "untracked") {
        const t = await ctx.workspace.read(projectId, relPath);
        if (signal?.aborted) return;
        parsed = t.binary ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] } : buildUntrackedDiff(t.text);
        truncated = !t.binary && t.truncated;
      } else {
        const d = await ctx.git.diff(projectId, relPath, { staged: target.section === "staged" });
        if (signal?.aborted) return;
        parsed = parseUnifiedDiff(d.patch); truncated = d.truncated;
        if (target.section === "unmerged" && parsed.empty) {
          const t = await ctx.workspace.read(projectId, relPath);
          if (signal?.aborted) return;
          parsed = t.binary ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] } : buildConflictDiff(t.text);
          truncated = !t.binary && t.truncated;
        }
      }
      if (truncated) this.setBanner("补丁体积超出上限，已截断展示前段内容。");
      this.setFooter(`${sectionLabel(target.section)} · +${parsed.additions} −${parsed.deletions}`, "Git 改动 · 只读");
      if (parsed.binary || parsed.empty) {
        this.bodyEl.replaceChildren(buildStateView(parsed.binary
          ? { iconName: "file", title: "二进制文件改动", desc: "二进制文件不展示文本行内差异。", meta: relPath }
          : { iconName: "git-diff", title: "无文本差异内容", desc: "可能是文件权限变化、纯重命名或空文件。", meta: relPath }));
        return;
      }
      const scroller = el("div", "diff-scroll is-swap");
      this.bodyEl.replaceChildren(scroller);
      this.attachScroller(scroller);
      this.diffVList = new VirtualList({ container: scroller, rowHeight: DIFF_ROW_HEIGHT, overscan: 8, renderRow: renderDiffRowEl });
      this.diffVList.setItems(parsed.rows, false);
    } catch (err) {
      if (signal?.aborted) return;
      this.setFooter(relPath, "Git 改动");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "alert", tone: "danger", title: "无法获取 Git 改动", desc: formatApiError(err, "请稍后重试。"), meta: relPath,
      }));
    }
  }
}
