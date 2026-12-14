import type { createWorkspace } from "../sdk/workspace.ts";
/**
 * 预览视图内容舞台（preview.html 使用）：
 * - 统一承载三种内容：文件内容（代码 / Markdown 渲染与源码 / 图片 / CSV / 兜底卡）、对 HEAD 改动（行内 Diff）、提交内文件；
 * - 空态展示一句话 + 本对话最近碰过的文件列表（无记录时只留一句话）；
 * - 切换内容与改动时不闪白、不跳动，定位行居中偏上并柔闪一次。
 */
import { prepareTextPreview, type PreparedTextPreview } from "../core/files-state.ts";
import { baseName, fileExt, formatApiError, formatBytes, isPreviewImage, parentDir } from "../core/format.ts";
import type { ClassifiedGitStatus } from "../core/git-status.ts";
import { sectionLabel } from "../core/git-view.ts";
import { languageDisplayName, tokenizeLine, type LanguageId, type LineState } from "../core/highlight.ts";
import { isMarkdownFile } from "../core/markdown.ts";
import { computeLineScrollTop, computeVisibleLines, pickGitDiffForPath } from "../core/open-follow.ts";
import { isNotFoundError, isTooLargeError, type WorkspaceApi } from "../sdk/deskmate.ts";
import { el, icon, type IconName } from "./icons.ts";
import { buildMarkdownDocument } from "./markdown-view.ts";
import { buildStateView, type StateTone } from "./page-runtime.ts";
import { DIFF_ROW_HEIGHT, fetchCommitFileDiff, fetchTargetDiff, renderDiffRowEl } from "./preview-diff.ts";
import { VirtualList } from "./virtual-list.ts";

const CODE_ROW_HEIGHT = 20;
const WORD_WRAP_LINE_CAP = 4000;

export type MarkdownViewMode = "rendered" | "source";
export type PreviewTab = "content" | "diff" | "commit-file";

export interface PreviewLoadIO { workspace: WorkspaceApi; projectId: string; path: string; signal?: AbortSignal; }
export interface PreviewCallbacks {
  resolveImageUrl: (relPath: string) => Promise<string>;
  onOpenInternalFile: (relPath: string, line?: number) => void;
  onScrollSettle: () => void;
  onUserInteract: () => void;
}
export interface PreviewMountOpts {
  path: string; mode: string; wordWrap: boolean; preserveScroll: boolean; savedScrollTop: number; animateSwap: boolean;
  callbacks: PreviewCallbacks; attachScroller: (el: HTMLElement) => void;
  setBanner: (text: string | null) => void; setFooter: (left: string, right: string) => void;
}
export interface PreviewHandle {
  update?: (opts: PreviewMountOpts) => void;
  view?: () => { lines?: [number, number]; totalLines?: number; mountedLines?: number };
  scrollToLine?: (line: number) => void;
  dispose: () => void;
}
export interface Previewer<T = unknown> {
  id: string; match: (path: string) => boolean; icon: IconName; label: (path: string, data?: T) => string;
  modes?: readonly string[];
  load: (io: PreviewLoadIO) => Promise<LoadedPreview<T>>;
  mount: (host: HTMLElement, data: T, opts: PreviewMountOpts) => PreviewHandle;
}
export interface InfoData { reason: "binary" | "too-large" | "missing" | "error"; path: string; size?: number; mtimeMs?: number; errorText?: string; }
export type LoadedPreview<T = unknown> =
  | { status: "ok"; previewer: Previewer<T>; data: T; path: string; dispose?: () => void }
  | { status: "info"; data: InfoData; path: string }
  | { status: "aborted" };

interface TextData extends PreparedTextPreview { rawText: string; size: number; truncated: boolean; isMarkdown: boolean; }
interface ImageData { imageUrl: string; size?: number; mtimeMs?: number; }

async function readStatMeta(io: PreviewLoadIO): Promise<{ size?: number; mtimeMs?: number }> {
  try {
    const st = (await io.workspace.stat(io.projectId, [io.path]))[0];
    if (st && !("missing" in st)) return { size: st.size, mtimeMs: st.mtimeMs };
  } catch { /* 可选元信息 */ }
  return {};
}

async function readTextOrInfo<T>(
  io: PreviewLoadIO, previewer: Previewer<T>, map: (text: string, size: number, truncated: boolean) => T,
): Promise<LoadedPreview<T>> {
  if (io.signal?.aborted) return { status: "aborted" };
  try {
    const res = await io.workspace.read(io.projectId, io.path);
    if (io.signal?.aborted) return { status: "aborted" };
    if (res.binary) return { status: "info", path: io.path, data: { reason: "binary", path: io.path, size: res.size, ...(await readStatMeta(io)) } };
    return { status: "ok", previewer, path: io.path, data: map(res.text, res.size, res.truncated) };
  } catch (err) {
    if (io.signal?.aborted) return { status: "aborted" };
    if (isNotFoundError(err)) return { status: "info", path: io.path, data: { reason: "missing", path: io.path } };
    if (isTooLargeError(err)) return { status: "info", path: io.path, data: { reason: "too-large", path: io.path, ...(await readStatMeta(io)) } };
    return { status: "info", path: io.path, data: { reason: "error", path: io.path, errorText: formatApiError(err, "读取文件失败，请稍后重试。") } };
  }
}

function renderCodeLine(text: string, idx: number, lang: LanguageId, states: Uint8Array, digits: number, flashLine: number, targetLine = 0): HTMLElement {
  const row = el("div", flashLine === idx + 1 ? "code-line is-flash" : targetLine === idx + 1 ? "code-line is-target" : "code-line");
  const ln = el("span", "code-ln mono", String(idx + 1));
  ln.style.width = `${Math.max(34, digits * 7.5 + 16)}px`;
  const code = el("span", "code-txt mono");
  const tokens = tokenizeLine(text, lang, (states[idx] ?? 0) as LineState);
  if (!tokens.length) code.textContent = " ";
  else for (const t of tokens) code.appendChild(t.type === "plain" ? document.createTextNode(t.text) : el("span", `tok-${t.type}`, t.text));
  row.append(ln, code);
  return row;
}

function mountTextPreview(host: HTMLElement, data: TextData, opts: PreviewMountOpts): PreviewHandle {
  let scroller: HTMLElement | null = null, vlist: VirtualList<string> | null = null;
  // 跳到的那一行：闪完以后留一道细边，不用自己数行号（找茬「打开」#9），跳到别处才换
  let targetLine = 0;
  let flashLine = 0, flashTimer: ReturnType<typeof setTimeout> | null = null, lastWrap = false, lastMode = "";
  const clearFlash = () => { if (flashTimer !== null) { clearTimeout(flashTimer); flashTimer = null; } };
  let markdownAbort: AbortController | undefined;
  const disposeBody = () => {
    markdownAbort?.abort();
    markdownAbort = undefined;
    vlist?.dispose();
    vlist = null;
    scroller = null;
  };

  const draw = (o: PreviewMountOpts, forceRebuild: boolean) => {
    o.setBanner(data.plainFallback ? "文件超过 2 MiB 或 5 万行，已退回虚拟纯文本以保持流畅。"
      : data.truncated ? `文件较大（${formatBytes(data.size)}），仅展示前段内容。` : null);
    if (data.isMarkdown && !data.plainFallback && o.mode === "rendered") {
      disposeBody();
      const box = el("div", o.animateSwap ? "md-scroll is-swap" : "md-scroll");
      markdownAbort = new AbortController();
      box.appendChild(buildMarkdownDocument({
        signal: markdownAbort.signal, filePath: o.path, text: data.rawText, resolveImageUrl: o.callbacks.resolveImageUrl, onOpenInternalFile: o.callbacks.onOpenInternalFile,
      }));
      host.replaceChildren(box); scroller = box; o.attachScroller(box);
      if (o.preserveScroll) box.scrollTop = o.savedScrollTop;
      o.setFooter(`Markdown · 渲染 · ${data.lines.length.toLocaleString()} 行`, `${formatBytes(data.size)} · 只读`);
      lastMode = o.mode; lastWrap = o.wordWrap; return;
    }
    const badge = data.plainFallback ? "纯文本" : data.isMarkdown ? "Markdown · 源码" : languageDisplayName(o.path);
    o.setFooter(`${badge} · ${data.lines.length.toLocaleString()} 行`, `${formatBytes(data.size)} · 只读`);
    const wrap = o.wordWrap && !data.plainFallback;
    if (wrap) {
      disposeBody();
      const box = el("div", o.animateSwap ? "code-scroll is-wrapped is-swap" : "code-scroll is-wrapped");
      const cap = Math.min(data.lines.length, WORD_WRAP_LINE_CAP);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < cap; i++) frag.appendChild(renderCodeLine(data.lines[i] ?? "", i, data.lang, data.lineStates, data.gutterDigits, flashLine, targetLine));
      if (data.lines.length > cap) frag.appendChild(el("div", "code-wrap-note", `自动换行模式最多渲染前 ${cap.toLocaleString()} 行，关闭换行可虚拟滚动全部 ${data.lines.length.toLocaleString()} 行。`));
      box.appendChild(frag); host.replaceChildren(box); scroller = box; o.attachScroller(box);
      if (o.preserveScroll) box.scrollTop = o.savedScrollTop;
      lastMode = o.mode; lastWrap = wrap; return;
    }
    if (forceRebuild || !vlist || !scroller || lastWrap !== wrap || lastMode !== o.mode) {
      disposeBody();
      const box = el("div", o.animateSwap ? "code-scroll is-swap" : "code-scroll");
      host.replaceChildren(box); scroller = box; o.attachScroller(box);
      vlist = new VirtualList<string>({
        container: box, rowHeight: CODE_ROW_HEIGHT, overscan: 8,
        renderRow: (text, idx) => renderCodeLine(text, idx, data.lang, data.lineStates, data.gutterDigits, flashLine, targetLine),
      });
    }
    vlist.setItems(data.lines, o.preserveScroll);
    if (o.preserveScroll && scroller) { scroller.scrollTop = o.savedScrollTop; vlist.refresh(); }
    lastMode = o.mode; lastWrap = wrap;
  };

  draw(opts, true);
  return {
    update: (next) => draw(next, false),
    view: () => {
      const renderedMd = data.isMarkdown && !data.plainFallback && lastMode === "rendered";
      const lines = !renderedMd && scroller ? computeVisibleLines(scroller.scrollTop, scroller.clientHeight || 400, CODE_ROW_HEIGHT, data.lines.length) : undefined;
      return { ...(lines ? { lines } : {}), totalLines: data.lines.length, mountedLines: vlist?.mountedRowCount() ?? 0 };
    },
    scrollToLine: (line) => {
      if (!scroller || !data.lines.length) return;
      const clamped = Math.max(1, Math.min(data.lines.length, Math.floor(line)));
      clearFlash(); flashLine = clamped; targetLine = clamped;
      scroller.querySelectorAll(".code-line.is-target").forEach((n) => n.classList.remove("is-target"));
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        flashTimer = setTimeout(() => {
          flashTimer = null; flashLine = 0;
          scroller?.querySelectorAll(".code-line.is-flash").forEach((n) => { n.classList.remove("is-flash"); n.classList.add("is-target"); });
        }, 620);
      }
      if (vlist) { scroller.scrollTop = computeLineScrollTop(clamped, data.lines.length, CODE_ROW_HEIGHT, scroller.clientHeight || 400); vlist.refresh(); }
      else { const n = scroller.children[clamped - 1] as HTMLElement | undefined; if (n) scroller.scrollTop = Math.max(0, n.offsetTop - Math.floor((scroller.clientHeight || 400) * 0.35)); }
    },
    dispose: () => { clearFlash(); disposeBody(); },
  };
}

export const infoPreviewer: Previewer<InfoData> = {
  id: "info", match: () => false, icon: "file", label: (p) => fileExt(p).slice(1).toUpperCase() || "文件",
  load: async (io) => ({ status: "info", path: io.path, data: { reason: "error", path: io.path } }),
  mount: (host, data, opts) => {
    opts.setBanner(null); opts.setFooter("", "");
    const ext = fileExt(data.path);
    const typeLabel = data.reason === "binary" ? (ext ? `二进制文件 (${ext})` : "二进制文件") : languageDisplayName(data.path);
    const spec: Record<InfoData["reason"], { iconName: "file" | "alert"; tone: StateTone; title: string; desc: string }> = {
      binary: { iconName: "file", tone: "neutral", title: "二进制文件，暂不支持内联预览", desc: "包含非文本内容，为节省内存跳过直接展示。" },
      "too-large": { iconName: "alert", tone: "warn", title: "文件太大，超出预览上限", desc: "体积超过只读接口允许的单次预览限额，暂不展开全文。" },
      missing: { iconName: "file", tone: "warn", title: "找不到这个文件", desc: "项目目录里现在没有这个路径，可能已被移动或删除。" },
      error: { iconName: "alert", tone: "danger", title: "读取文件失败", desc: data.errorText ?? "请稍后刷新重试。" },
    };
    const dl = el("dl", "info-meta-grid");
    dl.append(el("dt", "", "类型"), el("dd", "mono", typeLabel));
    if (data.size !== undefined) dl.append(el("dt", "", "大小"), el("dd", "mono", formatBytes(data.size)));
    if (data.mtimeMs) dl.append(el("dt", "", "修改时间"), el("dd", "mono", new Date(data.mtimeMs).toLocaleString()));
    host.replaceChildren(buildStateView({
      ...spec[data.reason],
      meta: data.path,
      ...(data.reason !== "missing" ? { extra: [dl] } : {}),
    }));
    return { dispose: () => {} };
  },
};

const imagePreviewer: Previewer<ImageData> = {
  id: "image", match: isPreviewImage, icon: "file-image", label: (p) => fileExt(p).slice(1).toUpperCase() || "图片",
  load: async (io) => {
    if (io.signal?.aborted) return { status: "aborted" };
    try {
      const meta = await readStatMeta(io);
      if (io.signal?.aborted) return { status: "aborted" };
      const imageUrl = await io.workspace.contentUrl(io.projectId, io.path);
      if (io.signal?.aborted) {
        URL.revokeObjectURL(imageUrl);
        return { status: "aborted" };
      }
      return {
        status: "ok", previewer: imagePreviewer, path: io.path, data: { imageUrl, ...meta },
        dispose: () => URL.revokeObjectURL(imageUrl),
      };
    } catch (err) {
      if (io.signal?.aborted) return { status: "aborted" };
      const reason = isNotFoundError(err) ? "missing" : isTooLargeError(err) ? "too-large" : "error";
      return { status: "info", path: io.path, data: { reason, path: io.path, errorText: formatApiError(err, "读取图片失败。") } };
    }
  },
  mount: (host, data, opts) => {
    opts.setBanner(null);
    const wrap = el("div", opts.animateSwap ? "img-stage is-swap" : "img-stage");
    const frame = el("div", "img-frame");
    const img = document.createElement("img");
    img.src = data.imageUrl; img.alt = opts.path; img.className = "img-preview";
    const metaEl = el("div", "img-caption mono", data.size !== undefined ? formatBytes(data.size) : "加载中…");
    img.addEventListener("load", () => {
      const dims = `${img.naturalWidth} × ${img.naturalHeight} px`;
      const parts = [dims, ...(data.size !== undefined ? [formatBytes(data.size)] : [])];
      metaEl.textContent = parts.join(" · ");
      opts.setFooter(`${imagePreviewer.label(opts.path)} · ${dims}`, `${data.size !== undefined ? `${formatBytes(data.size)} · ` : ""}只读`);
    });
    img.addEventListener("error", () => { metaEl.textContent = "图片无法加载"; });
    frame.append(img); wrap.append(frame, metaEl); host.replaceChildren(wrap);
    opts.setFooter(opts.path, "图片 · 只读");
    return { dispose: () => {} };
  },
};

const csvPreviewer: Previewer<{ text: string; size: number; truncated: boolean }> = {
  id: "csv", match: (p) => /\.(csv|tsv)$/i.test(p), icon: "file-code", label: (p) => (fileExt(p) === ".tsv" ? "TSV 表格" : "CSV 表格"),
  load: (io) => readTextOrInfo(io, csvPreviewer, (text, size, truncated) => ({ text, size, truncated })),
  mount: (host, data, opts) => {
    let disposed = false;
    opts.setBanner(data.truncated ? `文件较大（${formatBytes(data.size)}），仅展示前段内容。` : null);
    host.replaceChildren(buildStateView({ iconName: "file-code", title: "正在解析表格…", loading: true }));
    void import("./preview-csv.ts").then(({ mountCsvTable }) => {
      if (disposed) return;
      const m = mountCsvTable(host, opts.path, data.text, opts.animateSwap);
      opts.attachScroller(m.scroller); opts.setFooter(m.footerLeft, `${formatBytes(data.size)} · 只读`);
    }).catch(() => { if (!disposed) host.replaceChildren(buildStateView({ iconName: "alert", tone: "danger", title: "表格预览器加载失败" })); });
    return { dispose: () => { disposed = true; } };
  },
};

const markdownPreviewer: Previewer<TextData> = {
  id: "markdown", match: isMarkdownFile, icon: "book-open", label: () => "Markdown", modes: ["rendered", "source"],
  load: (io) => readTextOrInfo(io, markdownPreviewer, (rawText, size, truncated) => ({ rawText, ...prepareTextPreview(io.path, rawText, size), size, truncated, isMarkdown: true })),
  mount: mountTextPreview,
};

const codePreviewer: Previewer<TextData> = {
  id: "code", match: () => true, icon: "file-code", label: languageDisplayName,
  load: (io) => readTextOrInfo(io, codePreviewer, (rawText, size, truncated) => ({ rawText, ...prepareTextPreview(io.path, rawText, size), size, truncated, isMarkdown: false })),
  mount: mountTextPreview,
};

export const PREVIEWERS: readonly Previewer<any>[] = [imagePreviewer, csvPreviewer, markdownPreviewer, codePreviewer];
export const loadPreview = (io: PreviewLoadIO): Promise<LoadedPreview> =>
  (PREVIEWERS.find((p) => p.match(io.path)) ?? (codePreviewer as Previewer<any>)).load(io);

export function disposeLoadedPreview(loaded: LoadedPreview | null): void {
  if (loaded?.status === "ok") loaded.dispose?.();
}

export class PreviewStageView {
  readonly rootEl = el("section", "preview-pane");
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
    this.rootEl.setAttribute("aria-label", "文件预览");
    this.bannerEl.hidden = true;
    this.footerEl.hidden = true;
    this.rootEl.append(this.bannerEl, this.bodyEl, this.footerEl);
    const markUser = () => this.callbacks.onUserInteract();
    this.bodyEl.addEventListener("pointerdown", markUser, { passive: true });
    this.bodyEl.addEventListener("wheel", markUser, { passive: true });
    this.bodyEl.addEventListener("keydown", markUser);
    this.onScrollBound = () => { if (performance.now() > this.progScrollUntil) markUser(); this.callbacks.onScrollSettle(); };
  }

  getScrollTop(): number { return this.scrollEl?.scrollTop ?? 0; }
  getVisibleLines(): [number, number] | undefined { return this.activeHandle?.view?.().lines; }
  getMetrics(): { totalLines: number; mountedLines: number } {
    const v = this.activeHandle?.view?.();
    return { totalLines: v?.totalLines ?? 0, mountedLines: v?.mountedLines ?? 0 };
  }
  scrollToLine(line: number): void { this.progScrollUntil = performance.now() + 260; this.activeHandle?.scrollToLine?.(line); this.callbacks.onScrollSettle(); }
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
    this.scrollEl?.removeEventListener("scroll", this.onScrollBound); this.scrollEl = null;
  }
  private setBanner = (text: string | null) => { this.bannerEl.hidden = !text; if (text) this.bannerEl.replaceChildren(icon("alert", "ic-xs"), el("span", "", text)); };
  private setFooter = (left: string, right: string) => {
    this.footerEl.hidden = !left && !right;
    if (!this.footerEl.hidden) this.footerEl.replaceChildren(el("span", "mono footer-path", left), el("span", "mono", right));
  };

  /** 空态：一句话 + 可选「这个对话最近碰过的文件」快捷列表；没有记录时只留一句话。 */
  renderEmpty(recentFiles: readonly string[], onPickRecent: (path: string) => void): void {
    this.clearActive(); this.activeLoaded = null; this.activePath = null; this.setBanner(null); this.setFooter("", "");
    const extra: HTMLElement[] = [];
    if (recentFiles.length > 0) {
      const box = el("div", "recent-box");
      const head = el("div", "recent-head");
      head.append(icon("clock", "ic-xs"), el("span", "", "这个对话最近碰过的文件"));
      const list = el("div", "recent-list");
      for (const rel of recentFiles.slice(0, 6)) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "recent-item";
        btn.title = rel;
        const dir = parentDir(rel);
        btn.append(
          icon(isPreviewImage(rel) ? "file-image" : "file-code", "ic-xs"),
          el("span", "recent-name", baseName(rel)),
          ...(dir ? [el("span", "recent-dir mono", dir)] : []),
        );
        btn.addEventListener("click", () => onPickRecent(rel));
        list.appendChild(btn);
      }
      box.append(head, list);
      extra.push(box);
    }
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "code",
      title: "点一个文件即可在这里预览",
      desc: "从左侧文件树、底部 Git 改动或对话里的文件链接打开。",
      ...(extra.length ? { extra } : {}),
    }));
  }

  renderContent(loaded: LoadedPreview | null, opts: { mode: string; wordWrap: boolean; preserveScroll: boolean; savedScrollTop?: number; animateSwap?: boolean }): void {
    if (!loaded || (loaded.status !== "ok" && loaded.status !== "info")) return;
    const sameLoaded = loaded === this.activeLoaded && this.activeHandle !== null && this.diffVList === null;
    const mountOpts: PreviewMountOpts = {
      path: loaded.path, mode: opts.mode, wordWrap: opts.wordWrap,
      preserveScroll: opts.preserveScroll, savedScrollTop: opts.savedScrollTop ?? 0,
      animateSwap: Boolean(opts.animateSwap && this.activePath !== loaded.path),
      callbacks: this.callbacks, attachScroller: (s) => this.attachScroller(s), setBanner: this.setBanner, setFooter: this.setFooter,
    };
    this.progScrollUntil = performance.now() + 120;
    if (sameLoaded && this.activeHandle?.update) { this.activeHandle.update(mountOpts); return; }
    this.clearActive(); this.activeLoaded = loaded; this.activePath = loaded.path;
    this.activeHandle = loaded.status === "info" ? infoPreviewer.mount(this.bodyEl, loaded.data, mountOpts) : loaded.previewer.mount(this.bodyEl, loaded.data, mountOpts);
  }

  /** 切换至 Git 改动前先保留旧画面，待补丁就绪后一次性替换，避免闪白与抖动。 */
  async renderGitDiff(api: ReturnType<typeof createWorkspace>, projectId: string, relPath: string, gitStatus: ClassifiedGitStatus, signal?: AbortSignal): Promise<void> {
    const target = pickGitDiffForPath(gitStatus, relPath);
    if (!target) {
      this.clearActive(); this.activePath = relPath; this.setBanner(null);
      this.setFooter(relPath, "Git 改动 · 无差异");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "git-diff", title: "这个文件现在没有未提交的改动",
        desc: "工作区与暂存区均未检测到该文件相对 HEAD 的差异。", meta: relPath,
      }));
      return;
    }
    try {
      const res = await fetchTargetDiff(api, projectId, target, signal);
      if (!res || signal?.aborted) return;
      const { parsed, truncated } = res;
      this.clearActive(); this.activePath = relPath;
      this.setBanner(truncated ? "补丁体积超出上限，已截断展示前段内容。" : null);
      this.setFooter(`${sectionLabel(target.section)} · +${parsed.additions} −${parsed.deletions}`, "相对 HEAD · 只读");
      if (parsed.binary || parsed.empty) {
        this.bodyEl.replaceChildren(buildStateView(parsed.binary
          ? { iconName: "file", title: "二进制文件改动", desc: "二进制文件不展示文本行内差异。", meta: relPath }
          : { iconName: "git-diff", title: "无文本差异内容", desc: "可能是文件权限变化、纯重命名或空文件。", meta: relPath }));
        return;
      }
      const scroller = el("div", "diff-scroll is-swap");
      this.bodyEl.replaceChildren(scroller); this.attachScroller(scroller);
      this.diffVList = new VirtualList({ container: scroller, rowHeight: DIFF_ROW_HEIGHT, overscan: 8, renderRow: renderDiffRowEl });
      this.diffVList.setItems(parsed.rows, false);
    } catch (err) {
      if (signal?.aborted) return;
      this.clearActive(); this.setBanner(null); this.setFooter(relPath, "Git 改动");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "alert", tone: "danger", title: "无法获取 Git 改动",
        desc: formatApiError(err, "请稍后重试。"), meta: relPath,
      }));
    }
  }

  /** 第三种预览模式（宿主 ≥1.10）：某次提交里这个文件的改动，就绪后一次性替换不闪白。 */
  async renderCommitDiff(
    api: ReturnType<typeof createWorkspace>,
    projectId: string,
    relPath: string,
    commitOid: string,
    onBackToWorking: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const short = commitOid.slice(0, 7);
    const makeBackBtn = () => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "state-link-btn";
      btn.textContent = "查看这个文件现在的样子";
      btn.addEventListener("click", onBackToWorking);
      return btn;
    };
    try {
      const res = await fetchCommitFileDiff(api, projectId, relPath, commitOid, signal);
      if (!res || signal?.aborted) return;
      const { parsed, truncated } = res;
      this.clearActive();
      this.activeLoaded = null;
      this.activePath = relPath;
      this.setBanner(truncated ? "补丁体积超出上限，已截断展示前段内容。" : null);
      this.setFooter(`提交 ${short} · +${parsed.additions} −${parsed.deletions}`, "历史提交改动 · 只读");
      if (parsed.binary || parsed.empty) {
        this.bodyEl.replaceChildren(buildStateView({
          iconName: parsed.binary ? "file" : "git-diff",
          title: parsed.binary ? `提交 ${short} 中的二进制文件改动` : `提交 ${short} 中无文本差异`,
          desc: parsed.binary
            ? "二进制文件不展示文本行内差异。"
            : "可能是文件权限变化、纯重命名或该提交未改写此文件正文。",
          meta: relPath,
          extra: [makeBackBtn()],
        }));
        return;
      }
      const scroller = el("div", "diff-scroll is-swap");
      this.bodyEl.replaceChildren(scroller);
      this.attachScroller(scroller);
      this.diffVList = new VirtualList({ container: scroller, rowHeight: DIFF_ROW_HEIGHT, overscan: 8, renderRow: renderDiffRowEl });
      this.diffVList.setItems(parsed.rows, false);
    } catch (err) {
      if (signal?.aborted) return;
      this.clearActive();
      this.activeLoaded = null;
      this.setBanner(null);
      this.setFooter(`${relPath} @ ${short}`, "历史提交改动");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "alert",
        tone: "danger",
        title: `无法读取提交 ${short} 的改动`,
        desc: formatApiError(err, "请稍后重试。"),
        meta: relPath,
        extra: [makeBackBtn()],
      }));
    }
  }

  /** 第三种预览模式降级态（宿主 <1.10）：诚实说明当前宿主版本暂不支持读取提交内改动。 */
  renderCommitFileUnsupported(oid: string, relPath: string, onBackToWorking: () => void): void {
    this.clearActive(); this.activeLoaded = null; this.activePath = relPath; this.setBanner(null);
    this.setFooter(`${relPath} @ ${oid.slice(0, 7)}`, "历史提交快照");
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "state-link-btn";
    backBtn.textContent = "查看当前工作区版本";
    backBtn.addEventListener("click", onBackToWorking);
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "git-commit",
      tone: "warn",
      title: `暂不支持直接读取提交 ${oid.slice(0, 7)} 的文件内容`,
      desc: "这一版还看不了某次提交里的文件和改动，后面的版本会补上。",
      meta: relPath,
      extra: [backBtn],
    }));
  }
}
