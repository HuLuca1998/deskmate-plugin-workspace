/**
 * 预览视图内容舞台（preview.html 使用）：
 * - 统一承载三种内容：文件内容（代码 / Markdown 渲染与源码 / 图片 / CSV / 兜底卡）、对 HEAD 改动（行内 Diff）、提交内文件；
 * - 空态展示一句话 + 本对话最近碰过的文件列表（无记录时只留一句话）；
 * - 切换内容与改动时不闪白、不跳动，定位行居中偏上并柔闪一次。
 */
import { prepareTextPreview, textPreviewBanner } from "../core/files-state.ts";
import { baseName, fileExt, formatApiError, formatBytes, isPreviewImage, parentDir } from "../core/format.ts";
import type { ClassifiedGitStatus } from "../core/git-status.ts";
import { sectionLabel } from "../core/git-view.ts";
import { languageDisplayName } from "../core/highlight.ts";
import { isMarkdownFile } from "../core/markdown.ts";
import { LatestOnly, pickGitDiffForPath } from "../core/open-follow.ts";
import { isNotFileError, isNotFoundError, isTooLargeError, type WorkspaceApi } from "../sdk/deskmate.ts";
import type { createWorkspace } from "../sdk/workspace.ts";
import { el, icon, iconButton, type IconName } from "./icons.ts";
import { buildStateView, type StateTone } from "./page-runtime.ts";
import { DIFF_ROW_HEIGHT, fetchCommitFileDiff, fetchTargetDiff, renderDiffRowEl } from "./preview-diff.ts";
import { mountTextPreview, type TextData, type TextEncoding } from "./preview-text.ts";
import { VirtualList } from "./virtual-list.ts";

export type MarkdownViewMode = "rendered" | "source";
export type PreviewTab = "content" | "diff" | "commit-file";

interface PreviewLoadIO { workspace: WorkspaceApi; projectId: string; path: string; signal?: AbortSignal; }
interface PreviewCallbacks {
  resolveImageUrl: (relPath: string) => Promise<string>;
  onOpenInternalFile: (relPath: string, line?: number) => void;
  onScrollSettle: () => void;
  onUserInteract: () => void;
  /** 信息卡上的「重新读取」：把当前文件再读一遍 */
  onRetry: () => void;
  /** 用默认应用打开 / 在访达中显示。只在 macOS 客户端里给（available 每次画卡片时问） */
  systemOpen?: { available: () => boolean; openDefault: (relPath: string) => void; reveal: (relPath: string) => void };
}
export interface PreviewMountOpts {
  path: string; mode: string; wordWrap: boolean; preserveScroll: boolean; savedScrollTop: number; savedScrollLeft: number; animateSwap: boolean;
  callbacks: PreviewCallbacks; attachScroller: (el: HTMLElement) => void;
  setBanner: (text: string | null) => void; setFooter: (left: string, right: string) => void;
}
export interface PreviewHandle {
  update?: (opts: PreviewMountOpts) => void;
  view?: () => { lines?: [number, number]; totalLines?: number; mountedLines?: number };
  scrollToLine?: (line: number) => void;
  dispose: () => void;
}
interface Previewer<T = unknown> {
  id: string; match: (path: string) => boolean; icon: IconName; label: (path: string, data?: T) => string;
  modes?: readonly string[];
  load: (io: PreviewLoadIO) => Promise<LoadedPreview<T>>;
  mount: (host: HTMLElement, data: T, opts: PreviewMountOpts) => PreviewHandle;
}
interface InfoData { reason: "binary" | "too-large" | "missing" | "not-file" | "error"; path: string; size?: number; mtimeMs?: number; errorText?: string; }
export type LoadedPreview<T = unknown> =
  | { status: "ok"; previewer: Previewer<T>; data: T; path: string; dispose?: () => void }
  | { status: "info"; data: InfoData; path: string }
  | { status: "aborted" };

interface ImageData { imageUrl: string; size?: number; mtimeMs?: number; }

async function readStatMeta(io: PreviewLoadIO): Promise<{ size?: number; mtimeMs?: number }> {
  try {
    const st = (await io.workspace.stat(io.projectId, [io.path]))[0];
    if (st && !("missing" in st)) return { size: st.size, mtimeMs: st.mtimeMs };
  } catch { /* 可选元信息 */ }
  return {};
}

async function readTextOrInfo<T>(
  io: PreviewLoadIO, previewer: Previewer<T>, map: (text: string, size: number, truncated: boolean, encoding: TextEncoding) => T,
): Promise<LoadedPreview<T>> {
  if (io.signal?.aborted) return { status: "aborted" };
  try {
    const res = await io.workspace.read(io.projectId, io.path);
    if (io.signal?.aborted) return { status: "aborted" };
    if (res.binary) return { status: "info", path: io.path, data: { reason: "binary", path: io.path, size: res.size, ...(await readStatMeta(io)) } };
    return { status: "ok", previewer, path: io.path, data: map(res.text, res.size, res.truncated, res.encoding) };
  } catch (err) {
    if (io.signal?.aborted) return { status: "aborted" };
    if (isNotFoundError(err)) return { status: "info", path: io.path, data: { reason: "missing", path: io.path } };
    if (isNotFileError(err)) return { status: "info", path: io.path, data: { reason: "not-file", path: io.path } };
    if (isTooLargeError(err)) return { status: "info", path: io.path, data: { reason: "too-large", path: io.path, ...(await readStatMeta(io)) } };
    return { status: "info", path: io.path, data: { reason: "error", path: io.path, errorText: formatApiError(err, "读取文件失败，请稍后重试。") } };
  }
}

const infoPreviewer: Previewer<InfoData> = {
  id: "info", match: () => false, icon: "file", label: (p) => fileExt(p).slice(1).toUpperCase() || "文件",
  load: async (io) => ({ status: "info", path: io.path, data: { reason: "error", path: io.path } }),
  mount: (host, data, opts) => {
    opts.setBanner(null); opts.setFooter("", "");
    const ext = fileExt(data.path);
    const typeLabel = data.reason === "binary" ? (ext ? `二进制文件 (${ext})` : "二进制文件") : languageDisplayName(data.path);
    const spec: Record<InfoData["reason"], { iconName: "file" | "folder" | "alert"; tone: StateTone; title: string; desc: string }> = {
      binary: { iconName: "file", tone: "neutral", title: "二进制文件，暂不支持内联预览", desc: "包含非文本内容，为节省内存跳过直接展示。" },
      "too-large": { iconName: "alert", tone: "warn", title: "文件太大，超出预览上限", desc: "体积超过只读接口允许的单次预览限额，暂不展开全文。" },
      missing: { iconName: "file", tone: "warn", title: "找不到这个文件", desc: "项目目录里现在没有这个路径，可能已被移动或删除。" },
      "not-file": { iconName: "folder", tone: "neutral", title: "这不是一个文件", desc: "这个路径是文件夹或别的特殊文件，没有内容可以预览；文件夹请在文件树里看。" },
      error: { iconName: "alert", tone: "danger", title: "读取文件失败", desc: data.errorText ?? "请稍后刷新重试。" },
    };
    const extra: HTMLElement[] = [];
    if (data.reason === "binary" || data.reason === "too-large" || data.reason === "error") {
      const dl = el("dl", "info-meta-grid");
      dl.append(el("dt", "", "类型"), el("dd", "mono", typeLabel));
      if (data.size !== undefined) dl.append(el("dt", "", "大小"), el("dd", "mono", formatBytes(data.size)));
      if (data.mtimeMs) dl.append(el("dt", "", "修改时间"), el("dd", "mono", new Date(data.mtimeMs).toLocaleString()));
      extra.push(dl);
    }
    // 以前这张卡是死胡同：读失败没有重试，看不了的文件只能回文件树右键。动作只放真能用的
    const actions = el("div", "state-actions");
    if (data.reason === "error" || data.reason === "missing")
      actions.appendChild(iconButton("refresh", "重新读取这个文件", () => opts.callbacks.onRetry()));
    const sys = opts.callbacks.systemOpen;
    if (sys?.available() && data.reason !== "missing") {
      if (data.reason !== "not-file") actions.appendChild(iconButton("external-link", "用默认应用打开", () => sys.openDefault(data.path)));
      actions.appendChild(iconButton("folder-open", "在访达中显示", () => sys.reveal(data.path)));
    }
    if (actions.childElementCount > 0) extra.push(actions);
    host.replaceChildren(buildStateView({ ...spec[data.reason], meta: data.path, ...(extra.length ? { extra } : {}) }));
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
      const reason = isNotFoundError(err) ? "missing" : isNotFileError(err) ? "not-file" : isTooLargeError(err) ? "too-large" : "error";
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

const csvPreviewer: Previewer<{ text: string; size: number; truncated: boolean; encoding: TextEncoding }> = {
  id: "csv", match: (p) => /\.(csv|tsv)$/i.test(p), icon: "file-code", label: (p) => (fileExt(p) === ".tsv" ? "TSV 表格" : "CSV 表格"),
  load: (io) => readTextOrInfo(io, csvPreviewer, (text, size, truncated, encoding) => ({ text, size, truncated, encoding })),
  mount: (host, data, opts) => {
    let disposed = false;
    opts.setBanner(textPreviewBanner(data));
    host.replaceChildren(buildStateView({ iconName: "file-code", title: "正在解析表格…", loading: true }));
    void import("./preview-csv.ts").then(({ mountCsvTable }) => {
      if (disposed) return;
      // 文件一变就重画：滚到哪儿了要放回去（以前每次都回左上角，agent 往里追加数据时没法看）
      const m = mountCsvTable(host, opts.path, data.text, {
        animateSwap: opts.animateSwap, truncated: data.truncated,
        scrollTop: opts.preserveScroll ? opts.savedScrollTop : 0, scrollLeft: opts.preserveScroll ? opts.savedScrollLeft : 0,
      });
      opts.attachScroller(m.scroller); opts.setFooter(m.footerLeft, `${formatBytes(data.size)} · 只读`);
      opts.setBanner([textPreviewBanner(data), ...m.notes].filter(Boolean).join(" ") || null);
    }).catch(() => { if (!disposed) host.replaceChildren(buildStateView({ iconName: "alert", tone: "danger", title: "表格预览器加载失败" })); });
    return { dispose: () => { disposed = true; } };
  },
};

const markdownPreviewer: Previewer<TextData> = {
  id: "markdown", match: isMarkdownFile, icon: "book-open", label: () => "Markdown", modes: ["rendered", "source"],
  load: (io) => readTextOrInfo(io, markdownPreviewer, (rawText, size, truncated, encoding) => ({ rawText, ...prepareTextPreview(io.path, rawText, size), size, truncated, encoding, isMarkdown: true })),
  mount: mountTextPreview,
};

const codePreviewer: Previewer<TextData> = {
  id: "code", match: () => true, icon: "file-code", label: languageDisplayName,
  load: (io) => readTextOrInfo(io, codePreviewer, (rawText, size, truncated, encoding) => ({ rawText, ...prepareTextPreview(io.path, rawText, size), size, truncated, encoding, isMarkdown: false })),
  mount: mountTextPreview,
};

const PREVIEWERS: readonly Previewer<any>[] = [imagePreviewer, csvPreviewer, markdownPreviewer, codePreviewer];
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
  /** 正在显示的改动是哪一份（路径 + 来源）：同一份重取时原地换行，不回顶 */
  private diffKey: string | null = null;
  /** 每开始画一样东西记一次：异步的结果回来时不是最新的就不画 */
  private readonly latest = new LatestOnly();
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
  /** 读文件期间在舞台顶上走一条细进度条（慢的时候看得出点上了） */
  setLoading(on: boolean): void { this.rootEl.classList.toggle("is-loading", on); }
  /** 在横幅里说一句（打不开之类） */
  notify(text: string): void { this.setBanner(text); }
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
    this.diffVList?.dispose(); this.diffVList = null; this.diffKey = null;
    this.scrollEl?.removeEventListener("scroll", this.onScrollBound); this.scrollEl = null;
  }
  private setBanner = (text: string | null) => { this.bannerEl.hidden = !text; if (text) this.bannerEl.replaceChildren(icon("alert", "ic-xs"), el("span", "", text)); };
  private setFooter = (left: string, right: string) => {
    this.footerEl.hidden = !left && !right;
    if (!this.footerEl.hidden) this.footerEl.replaceChildren(el("span", "mono footer-path", left), el("span", "mono", right));
  };

  /** 空态：一句话 + 可选「这个对话最近碰过的文件」快捷列表；没有记录时只留一句话。 */
  renderEmpty(recentFiles: readonly string[], onPickRecent: (path: string) => void): void {
    this.latest.begin();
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
    this.latest.begin();
    const sameLoaded = loaded === this.activeLoaded && this.activeHandle !== null && this.diffVList === null;
    const mountOpts: PreviewMountOpts = {
      path: loaded.path, mode: opts.mode, wordWrap: opts.wordWrap,
      preserveScroll: opts.preserveScroll, savedScrollTop: opts.savedScrollTop ?? 0,
      savedScrollLeft: opts.preserveScroll ? (this.scrollEl?.scrollLeft ?? 0) : 0,
      animateSwap: Boolean(opts.animateSwap && this.activePath !== loaded.path),
      callbacks: this.callbacks, attachScroller: (s) => this.attachScroller(s), setBanner: this.setBanner, setFooter: this.setFooter,
    };
    this.progScrollUntil = performance.now() + 120;
    // 预览器画的时候抛错（内容怪到解析器没料到）：以前正文留着上一个文件、面包屑却已经换成新文件，主人会把 A 的内容当成 B 读。
    // 现在换成一张说明卡
    try {
      if (sameLoaded && this.activeHandle?.update) { this.activeHandle.update(mountOpts); return; }
      this.clearActive(); this.activeLoaded = loaded; this.activePath = loaded.path;
      this.activeHandle = loaded.status === "info" ? infoPreviewer.mount(this.bodyEl, loaded.data, mountOpts) : loaded.previewer.mount(this.bodyEl, loaded.data, mountOpts);
    } catch (error) {
      console.error("[workspace/preview] 预览器出错", error);
      this.clearActive(); this.activeLoaded = null; this.activePath = loaded.path;
      this.activeHandle = infoPreviewer.mount(this.bodyEl, { reason: "error", path: loaded.path, errorText: "预览这个文件时出错了，内容没有显示出来。" }, mountOpts);
    }
  }

  private mountDiffResult(
    relPath: string,
    key: string,
    parsed: import("../core/diff.ts").ParsedDiff,
    truncated: boolean,
    opts: {
      clearLoaded?: boolean;
      footerLeft: string;
      footerRight: string;
      binaryTitle: string;
      emptyTitle: string;
      emptyDesc: string;
      extra?: HTMLElement[];
    },
  ): void {
    const showsRows = !parsed.binary && !parsed.empty;
    // 同一份改动重取（别的文件变了引起的 git status 广播、这个文件又改了）：原地换行，滚到哪儿还在哪儿。
    // 以前每次都拆掉重建、回到第一行并重播切入动画，agent 干活时长 diff 根本读不下去
    if (showsRows && this.diffVList && this.diffKey === key) {
      this.setBanner(truncated ? "补丁体积超出上限，已截断展示前段内容。" : null);
      this.setFooter(opts.footerLeft, opts.footerRight);
      this.diffVList.setItems(parsed.rows, true);
      return;
    }
    this.clearActive();
    if (opts.clearLoaded) this.activeLoaded = null;
    this.activePath = relPath;
    this.setBanner(truncated ? "补丁体积超出上限，已截断展示前段内容。" : null);
    this.setFooter(opts.footerLeft, opts.footerRight);
    if (!showsRows) {
      this.bodyEl.replaceChildren(buildStateView({
        iconName: parsed.binary ? "file" : "git-diff",
        title: parsed.binary ? opts.binaryTitle : opts.emptyTitle,
        desc: parsed.binary ? "二进制文件不展示文本行内差异。" : opts.emptyDesc,
        meta: relPath,
        ...(opts.extra ? { extra: opts.extra } : {}),
      }));
      return;
    }
    const scroller = el("div", "diff-scroll is-swap");
    this.bodyEl.replaceChildren(scroller);
    this.attachScroller(scroller);
    this.diffVList = new VirtualList({ container: scroller, rowHeight: DIFF_ROW_HEIGHT, overscan: 8, renderRow: renderDiffRowEl });
    this.diffKey = key;
    this.diffVList.setItems(parsed.rows, false);
  }

  /** 切换至 Git 改动前先保留旧画面，待补丁就绪后一次性替换，避免闪白与抖动。 */
  async renderGitDiff(api: ReturnType<typeof createWorkspace>, projectId: string, relPath: string, gitStatus: ClassifiedGitStatus, signal?: AbortSignal): Promise<void> {
    const current = this.latest.begin();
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
      // 等的这一会儿主人切回了「内容」、点了别的文件：这份晚到的改动不画
      if (!res || signal?.aborted || !current()) return;
      this.mountDiffResult(relPath, `git:${target.section}:${relPath}`, res.parsed, res.truncated, {
        footerLeft: `${sectionLabel(target.section)} · +${res.parsed.additions} −${res.parsed.deletions}`,
        footerRight: "相对 HEAD · 只读",
        binaryTitle: "二进制文件改动",
        emptyTitle: "无文本差异内容",
        emptyDesc: "可能是文件权限变化、纯重命名或空文件。",
      });
    } catch (err) {
      if (signal?.aborted || !current()) return;
      this.clearActive(); this.setBanner(null); this.setFooter(relPath, "Git 改动");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "alert", tone: "danger", title: "无法获取 Git 改动",
        desc: formatApiError(err, "请稍后重试。"), meta: relPath,
      }));
    }
  }

  /** 历史提交文件改动模式：展示某次提交里单个文件的行内 Diff，就绪后一次性替换不闪白。 */
  async renderCommitDiff(
    api: ReturnType<typeof createWorkspace>,
    projectId: string,
    relPath: string,
    commitOid: string,
    onBackToWorking: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const current = this.latest.begin();
    const short = commitOid.slice(0, 7);
    const makeBackBtn = () => {
      const btn = Object.assign(el("button", "state-link-btn", "查看这个文件现在的样子"), { type: "button" });
      btn.addEventListener("click", onBackToWorking);
      return btn;
    };
    try {
      const res = await fetchCommitFileDiff(api, projectId, relPath, commitOid, signal);
      if (!res || signal?.aborted || !current()) return;
      this.mountDiffResult(relPath, `commit:${commitOid}:${relPath}`, res.parsed, res.truncated, {
        clearLoaded: true,
        footerLeft: `提交 ${short} · +${res.parsed.additions} −${res.parsed.deletions}`,
        footerRight: "历史提交改动 · 只读",
        binaryTitle: `提交 ${short} 中的二进制文件改动`,
        emptyTitle: `提交 ${short} 中无文本差异`,
        emptyDesc: "可能是文件权限变化、纯重命名或该提交未改写此文件正文。",
        extra: [makeBackBtn()],
      });
    } catch (err) {
      if (signal?.aborted || !current()) return;
      this.clearActive(); this.activeLoaded = null; this.setBanner(null);
      this.setFooter(`${relPath} @ ${short}`, "历史提交改动");
      this.bodyEl.replaceChildren(buildStateView({
        iconName: "alert", tone: "danger", title: `无法读取提交 ${short} 的改动`,
        desc: formatApiError(err, "请稍后重试。"), meta: relPath, extra: [makeBackBtn()],
      }));
    }
  }

  /** 提交号不像提交号（agent 写错了、存下来的旧状态坏了）：照实说，不说成「功能还没做」。 */
  renderInvalidCommit(oid: string, relPath: string, onBackToWorking: () => void): void {
    this.latest.begin();
    this.clearActive(); this.activeLoaded = null; this.activePath = relPath; this.setBanner(null);
    this.setFooter(`${relPath} @ ${oid.slice(0, 7)}`, "历史提交改动");
    const backBtn = Object.assign(el("button", "state-link-btn", "查看这个文件现在的样子"), { type: "button" });
    backBtn.addEventListener("click", onBackToWorking);
    this.bodyEl.replaceChildren(buildStateView({
      iconName: "git-commit", tone: "warn",
      title: "这个提交号无效",
      desc: `「${oid.slice(0, 64)}」不是 7 到 64 位十六进制的提交号，没法读它的改动。`,
      meta: relPath, extra: [backBtn],
    }));
  }
}
