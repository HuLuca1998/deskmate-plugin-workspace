import { clampPopoverLeft, filterSiblingEntries } from "../core/files-state.ts";
import { buildBreadcrumbs, isPreviewImage } from "../core/format.ts";
import type { WorkspaceListing } from "../sdk/deskmate.ts";
import { el, icon } from "./icons.ts";
import { dismissPopover } from "./project-bar.ts";

export interface BreadcrumbCallbacks {
  getListing: (dir: string) => Promise<WorkspaceListing | undefined>;
  onSelectDir: (fullPath: string) => Promise<void>;
  onSelectFile: (fullPath: string) => Promise<void>;
}

/**
 * 顶部面包屑路径导航与同级快速跳转弹层控制器。
 */
export class BreadcrumbController {
  readonly rootEl: HTMLElement;
  private readonly callbacks: BreadcrumbCallbacks;
  private openPopover: HTMLElement | null = null;
  private popSeq = 0;
  private lastPath = "";
  private readonly onDocClick: (ev: MouseEvent) => void;

  constructor(callbacks: BreadcrumbCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = el("nav", "crumbs");
    this.rootEl.setAttribute("aria-label", "文件路径导航");

    this.onDocClick = (ev: MouseEvent) => {
      if (this.openPopover && !this.openPopover.contains(ev.target as Node)) {
        this.close();
      }
    };
    document.addEventListener("click", this.onDocClick);
  }

  get isOpen(): boolean {
    return this.openPopover !== null;
  }

  close(immediate = false): void {
    this.popSeq++;
    if (this.openPopover) {
      const pop = this.openPopover;
      this.openPopover = null;
      if (immediate) pop.remove();
      else dismissPopover(pop);
    }
  }

  dispose(): void {
    this.close(true);
    document.removeEventListener("click", this.onDocClick);
  }

  rerender(): void {
    if (this.lastPath) this.render(this.lastPath);
  }

  render(filePath: string): void {
    this.lastPath = filePath;
    this.rootEl.replaceChildren();
    if (!filePath) {
      this.rootEl.appendChild(el("span", "crumb-empty", "在右侧选择文件预览"));
      return;
    }
    const segs = buildBreadcrumbs(filePath);
    const compact = this.rootEl.clientWidth > 0 && this.rootEl.clientWidth < 260;
    const shown = compact && segs.length > 1 ? [segs[segs.length - 1]!] : segs;
    if (compact && segs.length > 1) {
      const parentSeg = segs[segs.length - 2]!;
      const dots = document.createElement("button");
      dots.type = "button";
      dots.className = "crumb-btn crumb-ellipsis";
      dots.textContent = "…";
      dots.title = `查看 ${parentSeg.path} 下的同级项`;
      dots.setAttribute("aria-label", dots.title);
      dots.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void this.openSiblingMenu(dots, parentSeg.path, filePath);
      });
      this.rootEl.append(dots, el("span", "crumb-sep", "/"));
    }
    shown.forEach((seg, idx) => {
      if (idx > 0) {
        this.rootEl.appendChild(el("span", "crumb-sep", "/"));
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `crumb-btn${seg.isLast ? " is-current" : ""}`;
      btn.textContent = seg.name;
      btn.title = seg.isLast ? `${filePath}（点击查看同级项）` : `查看 ${seg.parentDir || "根目录"} 下的同级项`;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void this.openSiblingMenu(btn, seg.parentDir, seg.path);
      });
      this.rootEl.appendChild(btn);
    });
  }

  private async openSiblingMenu(
    anchor: HTMLElement,
    dir: string,
    activePath: string,
  ): Promise<void> {
    this.close();
    const seq = ++this.popSeq;
    const listing = await this.callbacks.getListing(dir);
    if (!listing || seq !== this.popSeq) return;

    const pop = el("div", "crumb-popover");
    pop.setAttribute("role", "menu");
    const rect = anchor.getBoundingClientRect();
    pop.style.left = `${clampPopoverLeft(rect.left, window.innerWidth)}px`;
    pop.style.top = `${rect.bottom + 4}px`;

    const { items, total, truncated } = filterSiblingEntries(listing.entries);
    for (const entry of items) {
      const full = dir ? `${dir}/${entry.name}` : entry.name;
      const item = document.createElement("button");
      item.type = "button";
      item.className = `crumb-pop-item${full === activePath ? " is-active" : ""}`;
      item.append(
        icon(
          entry.kind === "dir" ? "folder" : isPreviewImage(full) ? "file-image" : "file-code",
          "ic-xs",
        ),
        el("span", "crumb-pop-name", entry.name),
      );
      item.addEventListener("click", () => {
        this.close();
        if (entry.kind === "dir") {
          void this.callbacks.onSelectDir(full);
        } else {
          void this.callbacks.onSelectFile(full);
        }
      });
      pop.appendChild(item);
    }
    if (truncated) {
      pop.appendChild(el("div", "crumb-pop-more", `仅列出前 ${items.length} 项，共 ${total} 项`));
    }

    document.body.appendChild(pop);
    this.openPopover = pop;
  }
}
