import { computeVirtualWindow } from "../core/tree.js";
/**
 * 固定行高虚拟滚动容器：
 * 无论总数据是 500 还是 50,000 行，只挂载视口内可见行 + 少量 overscan。
 * 使用 spacer + translateY 定位，避免大规模 DOM 重排。
 */
export class VirtualList {
    container;
    spacer;
    viewport;
    rowHeight;
    overscan;
    renderRow;
    items = [];
    rafId = 0;
    lastStart = -1;
    lastEnd = -1;
    resizeObserver;
    onScroll;
    constructor(opts) {
        this.container = opts.container;
        this.rowHeight = opts.rowHeight;
        this.overscan = opts.overscan ?? 4;
        this.renderRow = opts.renderRow;
        this.spacer = document.createElement("div");
        this.spacer.className = "vlist-spacer";
        this.viewport = document.createElement("div");
        this.viewport.className = "vlist-viewport";
        this.spacer.appendChild(this.viewport);
        this.container.replaceChildren(this.spacer);
        this.onScroll = () => this.scheduleRender(false);
        this.container.addEventListener("scroll", this.onScroll, { passive: true });
        this.resizeObserver = new ResizeObserver(() => this.scheduleRender(true));
        this.resizeObserver.observe(this.container);
    }
    setItems(items, preserveScroll = true) {
        this.items = items;
        if (!preserveScroll) {
            this.container.scrollTop = 0;
        }
        this.renderNow(true);
    }
    scrollToIndex(index) {
        const clamped = Math.max(0, Math.min(this.items.length - 1, index));
        const targetTop = clamped * this.rowHeight;
        const viewH = this.container.clientHeight || 400;
        if (targetTop < this.container.scrollTop ||
            targetTop + this.rowHeight > this.container.scrollTop + viewH) {
            this.container.scrollTop = Math.max(0, targetTop - Math.floor(viewH / 3));
        }
        this.renderNow(true);
    }
    /** 当前挂载在 DOM 中的行数（供测试与 5 万文件预算核验）。 */
    mountedRowCount() {
        return this.viewport.childElementCount;
    }
    refresh() {
        this.renderNow(true);
    }
    dispose() {
        cancelAnimationFrame(this.rafId);
        this.container.removeEventListener("scroll", this.onScroll);
        this.resizeObserver.disconnect();
    }
    scheduleRender(force) {
        if (this.rafId && !force)
            return;
        cancelAnimationFrame(this.rafId);
        this.rafId = requestAnimationFrame(() => {
            this.rafId = 0;
            this.renderNow(force);
        });
    }
    renderNow(force) {
        const viewH = this.container.clientHeight || 600;
        const win = computeVirtualWindow(this.items.length, this.container.scrollTop, viewH, this.rowHeight, this.overscan);
        this.spacer.style.height = `${win.totalHeight}px`;
        this.viewport.style.transform = `translate3d(0, ${win.offsetY}px, 0)`;
        if (!force && win.start === this.lastStart && win.end === this.lastEnd) {
            return;
        }
        this.lastStart = win.start;
        this.lastEnd = win.end;
        const frag = document.createDocumentFragment();
        for (let i = win.start; i < win.end; i++) {
            const item = this.items[i];
            if (item === undefined)
                continue;
            const node = this.renderRow(item, i);
            node.style.height = `${this.rowHeight}px`;
            frag.appendChild(node);
        }
        this.viewport.replaceChildren(frag);
    }
}
