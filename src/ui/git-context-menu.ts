/**
 * 分支树上下文菜单组件（支持鼠标右键与键盘 ContextMenu / Shift+F10 打开）：
 * - 完整键盘导航：上下方向键移动焦点、回车执行、Escape 关闭并归还焦点；
 * - 自动限制弹层在视口内，绝不裁切溢出；
 * - 退场复用 page-runtime 的 dismissPopover 动效。
 */
import { clampPopoverLeft } from "../core/files-state.ts";
import type { RefMenuItem } from "../core/git-actions.ts";
import { el } from "./icons.ts";
import { dismissPopover } from "./page-runtime.ts";

export type ActionRefMenuItem = Extract<RefMenuItem, { kind: "action" }>;

export class GitContextMenu {
  private pop: HTMLElement | null = null;
  private returnFocusEl: HTMLElement | null = null;
  private readonly onDocPointerDown: (ev: PointerEvent) => void;
  private readonly onDocKeyDown: (ev: KeyboardEvent) => void;

  constructor() {
    this.onDocPointerDown = (ev) => {
      if (this.pop && !this.pop.contains(ev.target as Node)) this.close(false);
    };
    this.onDocKeyDown = (ev) => {
      if (!this.pop) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.close(true);
        return;
      }
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const btns = [...this.pop.querySelectorAll<HTMLButtonElement>(".menu-item")];
        if (btns.length === 0) return;
        const cur = btns.indexOf(document.activeElement as HTMLButtonElement);
        const delta = ev.key === "ArrowDown" ? 1 : -1;
        const next = cur < 0 ? (delta > 0 ? 0 : btns.length - 1) : (cur + delta + btns.length) % btns.length;
        btns[next]?.focus();
      }
    };
    document.addEventListener("pointerdown", this.onDocPointerDown, true);
    document.addEventListener("keydown", this.onDocKeyDown, true);
  }

  get isOpen(): boolean { return this.pop !== null; }

  open(opts: {
    items: readonly RefMenuItem[];
    x: number;
    y: number;
    returnFocusEl: HTMLElement | null;
    onSelect: (item: ActionRefMenuItem) => void;
  }): void {
    this.close(false, true);
    if (opts.items.length === 0) return;

    const pop = el("div", "menu-popover git-ctx-menu");
    pop.setAttribute("role", "menu");
    for (const item of opts.items) {
      if (item.kind === "sep") {
        pop.appendChild(el("div", "menu-sep"));
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "menu-item git-ctx-item";
      btn.setAttribute("role", "menuitem");
      btn.dataset.actionId = item.id;
      const copy = el("span", "git-ctx-copy");
      copy.appendChild(el("span", "menu-item-label", item.label));
      if (item.hint) copy.appendChild(el("span", "git-ctx-hint", item.hint));
      btn.appendChild(copy);
      btn.addEventListener("click", () => {
        this.close(false, true);
        opts.onSelect(item);
      });
      pop.appendChild(btn);
    }

    document.body.appendChild(pop);
    const rect = pop.getBoundingClientRect();
    const width = Math.max(180, Math.round(rect.width));
    const height = Math.max(40, Math.round(rect.height));
    const left = clampPopoverLeft(opts.x, window.innerWidth, width);
    const top = Math.max(6, Math.min(opts.y, window.innerHeight - height - 6));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    this.pop = pop;
    this.returnFocusEl = opts.returnFocusEl;
    pop.querySelector<HTMLButtonElement>(".menu-item")?.focus();
  }

  close(restoreFocus: boolean, immediate = false): void {
    const prev = this.pop;
    const focusBack = this.returnFocusEl;
    this.pop = null;
    this.returnFocusEl = null;
    if (prev) {
      if (immediate) prev.remove();
      else dismissPopover(prev);
    }
    if (restoreFocus && focusBack?.isConnected) focusBack.focus();
  }

  dispose(): void {
    this.close(false, true);
    document.removeEventListener("pointerdown", this.onDocPointerDown, true);
    document.removeEventListener("keydown", this.onDocKeyDown, true);
  }
}
