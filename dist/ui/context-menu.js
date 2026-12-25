/**
 * 通用浮动菜单容器：右键菜单（文件树、Git 分支树）和按钮点出来的菜单（文件树「更多」、预览「更多」、面包屑的祖先目录）共用。
 * - 打开后焦点进菜单；↑ ↓ Home End 在 `.menu-item` 间移动，Esc / Tab 关掉并把焦点还给来处；
 * - 点菜单外面、点到宿主别处（本页面失焦）都关；
 * - 夹在视口里：横向、纵向都夹，比视口还高的由样式里的 max-height 加滚动条兜住；
 * - 退场复用 page-runtime 的 dismissPopover 动效。
 */
import { clampPopoverLeft } from "../core/files-state.js";
import { dismissPopover } from "./page-runtime.js";
const EDGE = 6;
export class FloatingContextMenu {
    pop = null;
    returnFocusEl = null;
    trigger = null;
    onDocPointerDown;
    onDocKeyDown;
    onWindowBlur;
    constructor() {
        this.onDocPointerDown = (ev) => {
            if (!this.pop || this.pop.contains(ev.target))
                return;
            // 点的是打开它的那个按钮：留给按钮自己的点击去关（不然这里先关了，点击又把它打开）
            if (this.trigger?.contains(ev.target))
                return;
            this.close(false);
        };
        this.onDocKeyDown = (ev) => {
            if (!this.pop)
                return;
            if (ev.key === "Escape" || ev.key === "Tab") {
                // Tab 也关：菜单挂在页面末尾，焦点带出去以后它还开着就够不回来了
                ev.preventDefault();
                ev.stopPropagation();
                this.close(true);
                return;
            }
            if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End") {
                ev.preventDefault();
                const btns = [...this.pop.querySelectorAll(".menu-item")];
                if (btns.length === 0)
                    return;
                const cur = btns.indexOf(document.activeElement);
                const delta = ev.key === "ArrowDown" ? 1 : -1;
                const next = ev.key === "Home" ? 0 : ev.key === "End" ? btns.length - 1
                    : cur < 0 ? (delta > 0 ? 0 : btns.length - 1) : (cur + delta + btns.length) % btns.length;
                btns[next]?.focus();
            }
        };
        this.onWindowBlur = () => { if (this.pop)
            this.close(false); };
        document.addEventListener("pointerdown", this.onDocPointerDown, true);
        document.addEventListener("keydown", this.onDocKeyDown, true);
        window.addEventListener("blur", this.onWindowBlur);
    }
    get isOpen() { return this.pop !== null; }
    /** 现在开着的菜单是不是这个按钮点出来的（按钮再点一下是关） */
    openedBy(trigger) { return this.pop !== null && this.trigger === trigger; }
    /**
     * trigger：点出这个菜单的按钮（「更多」之类）。给了它，菜单关掉时焦点还给它，并替它维护 aria-expanded；
     * 右键菜单没有按钮，用 returnFocusEl 指明焦点还给谁。
     */
    open(pop, opts) {
        this.close(false, true);
        document.body.appendChild(pop);
        // 用布局尺寸量（offsetWidth / offsetHeight）：弹层这时正处在进场动画的第一帧（scale 0.96），按画出来的矩形量会偏小
        const width = Math.max(opts.minWidth ?? 180, pop.offsetWidth);
        const height = Math.max(40, pop.offsetHeight);
        pop.style.left = `${clampPopoverLeft(opts.x, window.innerWidth, width, EDGE)}px`;
        pop.style.top = `${Math.max(EDGE, Math.min(opts.y, window.innerHeight - height - EDGE))}px`;
        this.pop = pop;
        this.trigger = opts.trigger ?? null;
        this.returnFocusEl = opts.returnFocusEl ?? opts.trigger ?? null;
        this.trigger?.setAttribute("aria-expanded", "true");
        pop.querySelector(".menu-item")?.focus();
    }
    close(restoreFocus, immediate = false) {
        const prev = this.pop;
        const focusBack = this.returnFocusEl;
        this.trigger?.setAttribute("aria-expanded", "false");
        this.pop = null;
        this.returnFocusEl = null;
        this.trigger = null;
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
        window.removeEventListener("blur", this.onWindowBlur);
    }
}
