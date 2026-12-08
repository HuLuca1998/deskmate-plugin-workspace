import { computeVirtualWindow } from "../core/tree.ts";

export interface VirtualListOptions<T> {
  container: HTMLElement;
  rowHeight: number;
  overscan?: number;
  renderRow: (item: T, index: number) => HTMLElement;
  onClick?: (item: T, index: number, ev: MouseEvent) => void;
}

/**
 * 固定行高虚拟滚动容器（按下标复用 DOM 节点）：
 * - 只增删进出视口的行，保留已有行的文本选区、键盘焦点与 DOM 子树；
 * - 统一单点事件委托处理点击，避免每行绑定监听；
 * - 窗口切片未变化时 resize 不重画。
 */
export class VirtualList<T> {
  private readonly container: HTMLElement;
  private readonly spacer: HTMLElement;
  private readonly viewport: HTMLElement;
  private readonly rowHeight: number;
  private readonly overscan: number;
  private readonly renderRow: (item: T, index: number) => HTMLElement;
  private readonly onClick?: (item: T, index: number, ev: MouseEvent) => void;

  private items: readonly T[] = [];
  private readonly mounted = new Map<number, HTMLElement>();
  private readonly mountedItems = new Map<number, T>();
  private rafId = 0;
  private pendingForce = false;
  private lastStart = -1;
  private lastEnd = -1;
  private readonly resizeObserver: ResizeObserver;
  private readonly onScroll: () => void;
  private readonly onViewportClick?: (ev: MouseEvent) => void;

  constructor(opts: VirtualListOptions<T>) {
    this.container = opts.container;
    this.rowHeight = opts.rowHeight;
    this.overscan = opts.overscan ?? 4;
    this.renderRow = opts.renderRow;
    this.onClick = opts.onClick;

    this.spacer = document.createElement("div");
    this.spacer.className = "vlist-spacer";
    this.viewport = document.createElement("div");
    this.viewport.className = "vlist-viewport";
    this.spacer.appendChild(this.viewport);
    this.container.replaceChildren(this.spacer);

    this.onScroll = () => this.scheduleRender(false);
    this.container.addEventListener("scroll", this.onScroll, { passive: true });
    this.resizeObserver = new ResizeObserver(() => this.scheduleRender(false));
    this.resizeObserver.observe(this.container);

    if (this.onClick) {
      this.onViewportClick = (ev: MouseEvent) => {
        const target = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-vidx]") : null;
        if (!target || target.parentElement !== this.viewport) return;
        const idx = Number(target.dataset.vidx);
        const item = Number.isInteger(idx) ? this.items[idx] : undefined;
        if (item !== undefined) this.onClick?.(item, idx, ev);
      };
      this.viewport.addEventListener("click", this.onViewportClick);
    }
  }

  setItems(items: readonly T[], preserveScroll = true): void {
    this.items = items;
    if (!preserveScroll) this.container.scrollTop = 0;
    this.renderNow(true, false);
  }

  scrollToIndex(index: number): void {
    if (this.items.length === 0) return;
    const clamped = Math.max(0, Math.min(this.items.length - 1, index));
    const targetTop = clamped * this.rowHeight;
    const viewH = this.container.clientHeight || 400;
    if (targetTop < this.container.scrollTop || targetTop + this.rowHeight > this.container.scrollTop + viewH) {
      this.container.scrollTop = Math.max(0, targetTop - Math.floor(viewH / 3));
    }
    this.renderNow(false, false);
  }

  /** 原地更新当前已挂载行的状态（如切选中态），零节点重建。 */
  patchMounted(fn: (node: HTMLElement, item: T, index: number) => void): void {
    for (const [idx, node] of this.mounted) {
      const item = this.items[idx];
      if (item !== undefined) fn(node, item, idx);
    }
  }

  getMountedNode(index: number): HTMLElement | undefined {
    return this.mounted.get(index);
  }

  mountedRowCount(): number {
    return this.mounted.size;
  }

  refresh(): void {
    this.renderNow(true, true);
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.container.removeEventListener("scroll", this.onScroll);
    if (this.onViewportClick) this.viewport.removeEventListener("click", this.onViewportClick);
    this.resizeObserver.disconnect();
    this.mounted.clear();
    this.mountedItems.clear();
  }

  private scheduleRender(force: boolean): void {
    this.pendingForce = this.pendingForce || force;
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      const f = this.pendingForce;
      this.rafId = 0;
      this.pendingForce = false;
      this.renderNow(f, false);
    });
  }

  private renderNow(force: boolean, forceAll: boolean): void {
    const viewH = this.container.clientHeight || 600;
    const win = computeVirtualWindow(
      this.items.length,
      this.container.scrollTop,
      viewH,
      this.rowHeight,
      this.overscan,
    );

    this.spacer.style.height = `${win.totalHeight}px`;
    this.viewport.style.transform = `translate3d(0, ${win.offsetY}px, 0)`;

    if (!force && win.start === this.lastStart && win.end === this.lastEnd) return;
    this.lastStart = win.start;
    this.lastEnd = win.end;

    // 1. 移除离开窗口或数据引用变化的行
    for (const [idx, node] of this.mounted) {
      const out = idx < win.start || idx >= win.end;
      const changed = force && (forceAll || this.mountedItems.get(idx) !== this.items[idx]);
      if (out || changed) {
        node.remove();
        this.mounted.delete(idx);
        this.mountedItems.delete(idx);
      }
    }

    // 2. 按下标顺序补入新进窗口的行，已挂载且未变的行原地不动
    let cursor: Element | null = this.viewport.firstElementChild;
    for (let i = win.start; i < win.end; i++) {
      const item = this.items[i];
      if (item === undefined) continue;
      const existing = this.mounted.get(i);
      if (existing) {
        if (existing !== cursor) this.viewport.insertBefore(existing, cursor);
        cursor = existing.nextElementSibling;
      } else {
        const node = this.renderRow(item, i);
        node.style.height = `${this.rowHeight}px`;
        node.dataset.vidx = String(i);
        this.mounted.set(i, node);
        this.mountedItems.set(i, item);
        this.viewport.insertBefore(node, cursor);
      }
    }
  }
}
