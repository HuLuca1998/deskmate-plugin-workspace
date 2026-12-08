import { formatBytes } from "../core/format.ts";
import { tokenizeLine, type LanguageId, type LineState } from "../core/highlight.ts";
import { el, icon } from "./icons.ts";
import { buildEmptyCard } from "./project-bar.ts";
import { VirtualList } from "./virtual-list.ts";

const CODE_ROW_HEIGHT = 20;
const WORD_WRAP_LINE_CAP = 4000;

export interface PreviewState {
  path: string;
  kind: "text" | "image" | "binary" | "too-large" | "missing" | "error";
  lines?: string[];
  lineStates?: Uint8Array;
  lang?: LanguageId;
  gutterDigits?: number;
  size?: number;
  truncated?: boolean;
  imageUrl?: string;
  errorText?: string;
}

function renderCodeLineEl(
  lineText: string,
  index: number,
  lang: LanguageId,
  lineStates: Uint8Array,
  gutterDigits: number,
): HTMLElement {
  const row = el("div", "code-line");
  const ln = el("span", "code-ln mono", String(index + 1));
  ln.style.width = `${Math.max(36, gutterDigits * 8 + 18)}px`;
  const code = el("span", "code-txt mono");
  const state = (lineStates[index] ?? 0) as LineState;
  const tokens = tokenizeLine(lineText, lang, state);
  if (tokens.length === 0) {
    code.textContent = " ";
  } else {
    for (const tok of tokens) {
      if (tok.type === "plain") {
        code.appendChild(document.createTextNode(tok.text));
      } else {
        code.appendChild(el("span", `tok-${tok.type}`, tok.text));
      }
    }
  }
  row.append(ln, code);
  return row;
}

/**
 * 文件页左侧预览面板：支持代码虚拟滚动高亮、自动换行、图片预览以及二进制/超大/缺失提示卡。
 */
export class FilesPreviewView {
  readonly rootEl: HTMLElement;
  private readonly bannerEl: HTMLElement;
  private readonly bodyEl: HTMLElement;
  private readonly footerEl: HTMLElement;

  private codeScrollEl: HTMLElement | null = null;
  private codeVList: VirtualList<string> | null = null;
  private activePreview: PreviewState | null = null;

  constructor() {
    this.rootEl = el("section", "preview-pane");
    this.rootEl.setAttribute("aria-label", "文件预览");
    this.bannerEl = el("div", "warn-strip");
    this.bannerEl.hidden = true;
    this.bodyEl = el("div", "preview-body");
    this.footerEl = el("footer", "preview-footer");
    this.footerEl.hidden = true;
    this.rootEl.append(this.bannerEl, this.bodyEl, this.footerEl);
  }

  getScrollTop(): number {
    return this.codeScrollEl?.scrollTop ?? 0;
  }

  mountedLineCount(): number {
    return this.codeVList?.mountedRowCount() ?? 0;
  }

  dispose(): void {
    this.disposeCodeVList();
  }

  private disposeCodeVList(): void {
    if (this.codeVList) {
      this.codeVList.dispose();
      this.codeVList = null;
    }
    this.codeScrollEl = null;
  }

  render(
    preview: PreviewState | null,
    wordWrap: boolean,
    preserveScroll: boolean,
    savedScrollTop = 0,
  ): void {
    this.activePreview = preview;
    if (!preview) {
      this.disposeCodeVList();
      this.bannerEl.hidden = true;
      this.footerEl.hidden = true;
      this.bodyEl.replaceChildren(
        buildEmptyCard({
          iconName: "file-code",
          title: "选择文件开始预览",
          desc: "点击右侧文件树中的任意文件，第一版提供只读代码高亮、虚拟滚动与图片预览。",
        }),
      );
      return;
    }

    if (preview.kind === "text" && preview.truncated) {
      this.bannerEl.hidden = false;
      this.bannerEl.replaceChildren(
        icon("alert", "ic-sm"),
        el(
          "span",
          "",
          `文件内容较大（${formatBytes(preview.size ?? 0)}），已按单次上限截断，仅展示前段内容。`,
        ),
      );
    } else {
      this.bannerEl.hidden = true;
    }

    if (preview.kind === "image" && preview.imageUrl) {
      this.renderImage(preview);
      return;
    }

    if (preview.kind !== "text") {
      this.renderNonTextCard(preview);
      return;
    }

    this.renderText(preview, wordWrap, preserveScroll, savedScrollTop);
  }

  private renderImage(preview: PreviewState): void {
    this.disposeCodeVList();
    const stageWrap = el("div", "img-stage");
    const frame = el("div", "img-frame");
    const img = document.createElement("img");
    img.src = preview.imageUrl ?? "";
    img.alt = preview.path;
    img.className = "img-preview";
    const metaEl = el(
      "div",
      "img-caption mono",
      preview.size !== undefined ? formatBytes(preview.size) : "加载中…",
    );
    img.addEventListener("load", () => {
      const dims = `${img.naturalWidth} × ${img.naturalHeight}`;
      metaEl.textContent =
        preview.size !== undefined ? `${dims} · ${formatBytes(preview.size)}` : dims;
    });
    img.addEventListener("error", () => {
      metaEl.textContent = "图片无法加载";
    });
    frame.append(img);
    stageWrap.append(frame, metaEl);
    this.bodyEl.replaceChildren(stageWrap);
    this.footerEl.hidden = false;
    this.footerEl.replaceChildren(
      el("span", "mono", preview.path),
      el("span", "mono", "图片 · 只读"),
    );
  }

  private renderNonTextCard(preview: PreviewState): void {
    this.disposeCodeVList();
    this.footerEl.hidden = true;
    if (preview.kind === "binary") {
      this.bodyEl.replaceChildren(
        buildEmptyCard({
          iconName: "file",
          title: "二进制文件，无法作为文本预览",
          desc: "该文件包含非文本字节，只读预览跳过内容传输以节省内存。",
          meta: `${preview.path} · ${formatBytes(preview.size ?? 0)}`,
        }),
      );
      return;
    }
    if (preview.kind === "too-large") {
      this.bodyEl.replaceChildren(
        buildEmptyCard({
          iconName: "alert",
          title: "文件过大，超出预览上限",
          desc: "出于性能与内存保护，该文件超出只读接口允许的最大单次读取体积。",
          meta: preview.path,
        }),
      );
      return;
    }
    if (preview.kind === "missing") {
      this.bodyEl.replaceChildren(
        buildEmptyCard({
          iconName: "file",
          title: "文件已被移动或删除",
          desc: "磁盘上已找不到该路径，请在右侧文件树选择其他文件。",
          meta: preview.path,
        }),
      );
      return;
    }
    this.bodyEl.replaceChildren(
      buildEmptyCard({
        iconName: "alert",
        title: "读取文件失败",
        desc: preview.errorText ?? "请稍后刷新重试。",
        meta: preview.path,
      }),
    );
  }

  private renderText(
    preview: PreviewState,
    wordWrap: boolean,
    preserveScroll: boolean,
    savedScrollTop: number,
  ): void {
    const lines = preview.lines ?? [];
    const lang = preview.lang ?? "plain";
    const lineStates = preview.lineStates ?? new Uint8Array(lines.length);
    const digits = preview.gutterDigits ?? String(Math.max(1, lines.length)).length;

    this.footerEl.hidden = false;
    this.footerEl.replaceChildren(
      el("span", "mono", `${lang.toUpperCase()} · ${lines.length.toLocaleString()} 行`),
      el("span", "mono", `${formatBytes(preview.size ?? 0)} · 只读`),
    );

    if (wordWrap) {
      this.disposeCodeVList();
      const wrapBox = el("div", "code-scroll is-wrapped");
      const cap = Math.min(lines.length, WORD_WRAP_LINE_CAP);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < cap; i++) {
        frag.appendChild(renderCodeLineEl(lines[i] ?? "", i, lang, lineStates, digits));
      }
      if (lines.length > cap) {
        frag.appendChild(
          el(
            "div",
            "code-wrap-note",
            `自动换行模式最多渲染前 ${cap.toLocaleString()} 行，关闭换行可流畅虚拟滚动全部 ${lines.length.toLocaleString()} 行。`,
          ),
        );
      }
      wrapBox.appendChild(frag);
      this.bodyEl.replaceChildren(wrapBox);
      this.codeScrollEl = wrapBox;
      if (preserveScroll) wrapBox.scrollTop = savedScrollTop;
      return;
    }

    if (!this.codeScrollEl || !this.codeVList) {
      this.disposeCodeVList();
      const scroller = el("div", "code-scroll");
      this.bodyEl.replaceChildren(scroller);
      this.codeScrollEl = scroller;
      this.codeVList = new VirtualList<string>({
        container: scroller,
        rowHeight: CODE_ROW_HEIGHT,
        overscan: 8,
        renderRow: (text, idx) =>
          renderCodeLineEl(
            text,
            idx,
            this.activePreview?.lang ?? "plain",
            this.activePreview?.lineStates ?? new Uint8Array(0),
            this.activePreview?.gutterDigits ??
              String(Math.max(1, this.activePreview?.lines?.length ?? 1)).length,
          ),
      });
    }

    this.codeVList.setItems(lines, preserveScroll);
    if (preserveScroll && this.codeScrollEl) {
      this.codeScrollEl.scrollTop = savedScrollTop;
      this.codeVList.refresh();
    }
  }
}
