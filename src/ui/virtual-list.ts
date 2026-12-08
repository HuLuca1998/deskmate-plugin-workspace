import { computeVirtualWindow } from "../core/tree.ts";

export interface VirtualListOptions<T> {
  container: HTMLElement;
  rowHeight: number;
  overscan?: number;
  renderRow: (item: T, index: number) => HTMLElement;
}

/**
 * 固定行高虚拟滚动容器：
 * 无论总数据是 500 还是 50,000 行，只挂载视口内可见行 + 少量 overscan。
 * 使用 spacer + translateY 定位，避免大规模 DOM 重排。
 */
export class VirtualList<T> {
  private readonly container: HTMLElement;
  private readonly spacer: HTMLElement;
  private readonly viewport: HTMLElement;
  private readonly rowHeight: number;
  private readonly overscan: number;
  private readonly renderRow: (item: T, index: number) => HTMLElement;

  private items: readonly T[] = [];
  private rafId = 0;
  private lastStart = -1;
  private lastEnd = -1;
  private resizeObserver: ResizeObserver;
  private readonly onScroll: () => void;

  constructor(opts: VirtualListOptions<T>) {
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

  setItems(items: readonly T[], preserveScroll = true): void {
    this.items = items;
    if (!preserveScroll) {
      this.container.scrollTop = 0;
    }
    this.renderNow(true);
  }

  scrollToIndex(index: number): void {
    const clamped = Math.max(0, Math.min(this.items.length - 1, index));
    const targetTop = clamped * this.rowHeight;
    const viewH = this.container.clientHeight || 400;
    if (
      targetTop < this.container.scrollTop ||
      targetTop + this.rowHeight > this.container.scrollTop + viewH
    ) {
      this.container.scrollTop = Math.max(0, targetTop - Math.floor(viewH / 3));
    }
    this.renderNow(true);
  }

  /** 当前挂载在 DOM 中的行数（供测试与 5 万文件预算核验）。 */
  mountedRowCount(): number {
    return this.viewport.childElementCount;
  }

  refresh(): void {
    this.renderNow(true);
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.container.removeEventListener("scroll", this.onScroll);
    this.resizeObserver.disconnect();
  }

  private scheduleRender(force: boolean): void {
    if (this.rafId && !force) return;
    cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.renderNow(force);
    });
  }

  private renderNow(force: boolean): void {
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

    if (!force && win.start === this.lastStart && win.end === this.lastEnd) {
      return;
    }
    this.lastStart = win.start;
    this.lastEnd = win.end;

    const frag = document.createDocumentFragment();
    for (let i = win.start; i < win.end; i++) {
      const item = this.items[i];
      if (item === undefined) continue;
      const node = this.renderRow(item, i);
      node.style.height = `${this.rowHeight}px`;
      frag.appendChild(node);
    }
    this.viewport.replaceChildren(frag);
  }
}
