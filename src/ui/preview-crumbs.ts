/**
 * 预览视图顶栏面包屑：
 * - 点击任意目录段 → 通过 reveal-dir 广播在文件树中定位该目录；
 * - 窄宽（< 420px）时把前面的祖先目录折叠为 `…`，点 `…` 展开祖先目录菜单可逐级定位；
 * - 超长文件名采用响应式中间截断，悬停始终展示完整项目相对路径。
 */
import { clampPopoverLeft } from "../core/files-state.ts";
import { buildBreadcrumbs, splitFileNameForEllipsis, type BreadcrumbSegment } from "../core/format.ts";
import { el, icon } from "./icons.ts";
import { dismissPopover } from "./page-runtime.ts";

export interface PreviewCrumbsCallbacks {
  onLocateDir: (dirPath: string) => void;
  onLocateFile: (filePath: string) => void;
}

export class PreviewBreadcrumbs {
  readonly rootEl = el("nav", "crumbs");
  private readonly callbacks: PreviewCrumbsCallbacks;
  private lastPath = "";
  private commitOid: string | null = null;
  private compact = false;
  private popover: HTMLElement | null = null;
  private readonly onDocClick: (ev: MouseEvent) => void;

  constructor(callbacks: PreviewCrumbsCallbacks) {
    this.callbacks = callbacks;
    this.rootEl.setAttribute("aria-label", "当前文件路径");
    this.onDocClick = (ev) => {
      if (this.popover && !this.popover.contains(ev.target as Node)) this.close();
    };
    document.addEventListener("click", this.onDocClick);
  }

  get isOpen(): boolean { return this.popover !== null; }

  setCompact(compact: boolean): void {
    if (this.compact === compact) return;
    this.compact = compact;
    this.render(this.lastPath, this.commitOid);
  }

  close(immediate = false): void {
    if (!this.popover) return;
    const pop = this.popover;
    this.popover = null;
    if (immediate) pop.remove();
    else dismissPopover(pop);
  }

  dispose(): void {
    this.close(true);
    document.removeEventListener("click", this.onDocClick);
  }

  render(filePath: string, commitOid: string | null = null): void {
    this.lastPath = filePath;
    this.commitOid = commitOid;
    this.close(true);
    this.rootEl.replaceChildren();
    if (!filePath) {
      this.rootEl.appendChild(el("span", "crumb-empty", "预览"));
      return;
    }

    const segs = buildBreadcrumbs(filePath);
    const foldAncestors = this.compact && segs.length > 2;
    const hiddenSegs = foldAncestors ? segs.slice(0, segs.length - 1) : [];
    const shownSegs = foldAncestors ? [segs[segs.length - 1]!] : segs;

    if (hiddenSegs.length > 0) {
      const dots = document.createElement("button");
      dots.type = "button";
      dots.className = "crumb-btn crumb-ellipsis";
      dots.textContent = "…";
      dots.title = `祖先目录：${hiddenSegs[hiddenSegs.length - 1]!.path}（点击选择在树里定位）`;
      dots.setAttribute("aria-label", "展开祖先目录并在文件树中定位");
      dots.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (this.popover) this.close();
        else this.openAncestorsMenu(dots, hiddenSegs);
      });
      this.rootEl.append(dots, el("span", "crumb-sep", "/"));
    }

    shownSegs.forEach((seg, idx) => {
      if (idx > 0) this.rootEl.appendChild(el("span", "crumb-sep", "/"));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `crumb-btn${seg.isLast ? " is-current" : ""}`;
      if (seg.isLast) {
        const { head, tail } = splitFileNameForEllipsis(seg.name);
        btn.appendChild(el("span", "crumb-head", head));
        if (tail) btn.appendChild(el("span", "crumb-tail", tail));
        btn.title = `${filePath}（点击在文件树中定位）`;
        btn.setAttribute("aria-label", `在文件树中定位 ${filePath}`);
        btn.addEventListener("click", () => this.callbacks.onLocateFile(filePath));
      } else {
        btn.textContent = seg.name;
        btn.title = `在文件树中定位目录 ${seg.path}`;
        btn.setAttribute("aria-label", `在文件树中定位目录 ${seg.path}`);
        btn.addEventListener("click", () => this.callbacks.onLocateDir(seg.path));
      }
      this.rootEl.appendChild(btn);
    });

    if (commitOid) {
      const pill = el("span", "crumb-commit-pill mono");
      pill.append(icon("git-commit", "ic-xs"), el("span", "", commitOid.slice(0, 7)));
      pill.title = `正在查看提交 ${commitOid} 里这个文件的改动`;
      this.rootEl.appendChild(pill);
    }
  }

  private openAncestorsMenu(anchor: HTMLElement, ancestors: readonly BreadcrumbSegment[]): void {
    const pop = el("div", "menu-popover");
    pop.setAttribute("role", "menu");
    const rect = anchor.getBoundingClientRect();
    pop.style.left = `${clampPopoverLeft(rect.left, window.innerWidth, 210)}px`;
    pop.style.top = `${rect.bottom + 4}px`;

    for (const seg of ancestors) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "menu-item";
      btn.setAttribute("role", "menuitem");
      btn.append(icon("folder", "ic-xs"), el("span", "menu-item-label mono", seg.path));
      btn.addEventListener("click", () => {
        this.close();
        this.callbacks.onLocateDir(seg.path);
      });
      pop.appendChild(btn);
    }
    document.body.appendChild(pop);
    this.popover = pop;
  }
}
