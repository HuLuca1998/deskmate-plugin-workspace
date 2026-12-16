/**
 * 通用浮动上下文菜单容器（供文件树与 Git 分支树右键 / ContextMenu / Shift+F10 菜单共用）：
 * - 点击外部关闭；
 * - Escape 关闭并归还焦点，ArrowDown / ArrowUp 在 `.menu-item` 间循环移动焦点；
 * - 自动限制弹层在视口边界内，退场复用 page-runtime 的 dismissPopover 动效。
 */
import { clampPopoverLeft } from "../core/files-state.js";
import { dismissPopover } from "./page-runtime.js";
export class FloatingContextMenu {
    pop = null;
    returnFocusEl = null;
    onDocPointerDown;
    onDocKeyDown;
    constructor() {
        this.onDocPointerDown = (ev) => {
            if (this.pop && !this.pop.contains(ev.target))
                this.close(false);
        };
        this.onDocKeyDown = (ev) => {
            if (!this.pop)
                return;
            if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                this.close(true);
                return;
            }
            if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                ev.preventDefault();
                const btns = [...this.pop.querySelectorAll(".menu-item")];
                if (btns.length === 0)
                    return;
                const cur = btns.indexOf(document.activeElement);
                const delta = ev.key === "ArrowDown" ? 1 : -1;
                const next = cur < 0 ? (delta > 0 ? 0 : btns.length - 1) : (cur + delta + btns.length) % btns.length;
                btns[next]?.focus();
            }
        };
        document.addEventListener("pointerdown", this.onDocPointerDown, true);
        document.addEventListener("keydown", this.onDocKeyDown, true);
    }
    get isOpen() { return this.pop !== null; }
    open(pop, opts) {
        this.close(false, true);
        document.body.appendChild(pop);
        const rect = pop.getBoundingClientRect();
        const width = Math.max(opts.minWidth ?? 180, Math.round(rect.width));
        const height = Math.max(40, Math.round(rect.height));
        pop.style.left = `${clampPopoverLeft(opts.x, window.innerWidth, width)}px`;
        pop.style.top = `${Math.max(6, Math.min(opts.y, window.innerHeight - height - 6))}px`;
        this.pop = pop;
        this.returnFocusEl = opts.returnFocusEl;
        pop.querySelector(".menu-item")?.focus();
    }
    close(restoreFocus, immediate = false) {
        const prev = this.pop;
        const focusBack = this.returnFocusEl;
        this.pop = null;
        this.returnFocusEl = null;
        if (prev) {
            if (immediate)
                prev.remove();
            else
                dismissPopover(prev);
        }
        if (restoreFocus && focusBack?.isConnected)
            focusBack.focus();
    }
    dispose() {
        this.close(false, true);
        document.removeEventListener("pointerdown", this.onDocPointerDown, true);
        document.removeEventListener("keydown", this.onDocKeyDown, true);
    }
}
