import { computeVirtualWindow, nearestScrollTop, pickTabStop, rowToRefocus } from "../core/tree.ts";

export interface VirtualListOptions<T> {
  container: HTMLElement;
  rowHeight: number;
  overscan?: number;
  renderRow: (item: T, index: number) => HTMLElement;
  onClick?: (item: T, index: number, ev: MouseEvent) => void;
  /** 一行是谁（路径、引用名……）：数据换了一批后靠它把键盘焦点放回同一行。不给就按位置放回 */
  keyOf?: (item: T) => string | undefined;
  /**
   * 整个列表只留一个 Tab 停靠点（行是按钮的列表用）：几千行各是一个停靠点的话，键盘用户要按几千下 Tab 才出得去。
   * 行之间由调用方接方向键（list-keys.ts）。停靠点跟着上次聚焦的那一行走，滚走了就是当前挂着的第一行
   */
  roving?: boolean;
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
  private readonly keyOf?: (item: T) => string | undefined;
  private readonly roving: boolean;
  /** 停靠点在哪一行、那一行当时是谁（数据换了一批后靠它认回同一行） */
  private tabStop = 0;
  private tabStopItem: T | undefined;
  private readonly onFocusIn?: (ev: FocusEvent) => void;

  private items: readonly T[] = [];
  /** 末尾临时垫的空白：让靠近末尾的一行也能滚到顶上（打开文件夹时用）；滚回去用不着了就撤 */
  private tailPad = 0;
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
    this.keyOf = opts.keyOf;
    this.roving = opts.roving === true;

    this.spacer = document.createElement("div");
    this.spacer.className = "vlist-spacer";
    this.viewport = document.createElement("div");
    this.viewport.className = "vlist-viewport";
    // 两层包裹只是为了排版：容器是 tree / listbox 时，读屏软件要直接看到里面的行
    this.spacer.setAttribute("role", "presentation");
    this.viewport.setAttribute("role", "presentation");
    this.spacer.appendChild(this.viewport);
    this.container.replaceChildren(this.spacer);

    this.onScroll = () => this.scheduleRender(false);
    this.container.addEventListener("scroll", this.onScroll, { passive: true });
    this.resizeObserver = new ResizeObserver(() => this.scheduleRender(false));
    this.resizeObserver.observe(this.container);

    if (this.roving) {
      this.onFocusIn = (ev: FocusEvent) => {
        const row = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-vidx]") : null;
        if (!row || row.parentElement !== this.viewport) return;
        const idx = Number(row.dataset.vidx);
        if (!Number.isInteger(idx) || idx === this.tabStop) return;
        this.tabStop = idx;
        this.tabStopItem = this.items[idx];
        this.applyRoving();
      };
      this.viewport.addEventListener("focusin", this.onFocusIn);
    }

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
    // 停靠点跟着那一行走（按 keyOf 认），认不出来就留在原来的位置
    if (this.roving) {
      this.tabStop = Math.max(0, rowToRefocus(items, this.tabStop, this.tabStopItem, this.keyOf));
      this.tabStopItem = items[this.tabStop];
    }
    this.items = items;
    if (!preserveScroll) this.container.scrollTop = 0;
    this.renderNow(true, false);
  }

  /** 先垫好末尾空白、再滚到 top（打开文件夹时，folderRevealScrollTop 算好的两样） */
  scrollToTop(top: number, tailPad: number): void {
    // 只加不减：这次不用挪（算出来 0）时别把上次垫的撤了，撤由滚回去时的 renderNow 管
    this.tailPad = Math.max(this.tailPad, tailPad);
    this.spacer.style.height = `${this.items.length * this.rowHeight + this.tailPad}px`;
    this.container.scrollTop = Math.max(0, top);
    this.renderNow(false, false);
  }

  /**
   * 把某一行滚进视野。默认摆到视口 1/3 处（定位、跟随：让它显眼）；
   * "nearest" 只滚到刚好露出（键盘一行一行走：摆到 1/3 的话走到底边时一次跳 2/3 屏）。
   */
  scrollToIndex(index: number, mode: "third" | "nearest" = "third"): void {
    if (this.items.length === 0) return;
    const clamped = Math.max(0, Math.min(this.items.length - 1, index));
    const targetTop = clamped * this.rowHeight;
    const viewH = this.container.clientHeight || 400;
    if (mode === "nearest") {
      this.container.scrollTop = nearestScrollTop(clamped, this.rowHeight, this.container.scrollTop, viewH);
    } else if (targetTop < this.container.scrollTop || targetTop + this.rowHeight > this.container.scrollTop + viewH) {
      this.container.scrollTop = Math.max(0, targetTop - Math.floor(viewH / 3));
    }
    this.renderNow(false, false);
  }

  /** 滚到那一行并把键盘焦点给它（方向键导航用） */
  focusIndex(index: number): void {
    this.scrollToIndex(index, "nearest");
    this.mounted.get(index)?.focus({ preventScroll: true });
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
    if (this.onFocusIn) this.viewport.removeEventListener("focusin", this.onFocusIn);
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

    if (this.tailPad > 0 && this.container.scrollTop + viewH <= win.totalHeight) this.tailPad = 0;
    this.spacer.style.height = `${win.totalHeight + this.tailPad}px`;
    this.viewport.style.transform = `translate3d(0, ${win.offsetY}px, 0)`;

    if (!force && win.start === this.lastStart && win.end === this.lastEnd) return;
    this.lastStart = win.start;
    this.lastEnd = win.end;
    this.renderWindow(win.start, win.end, force, forceAll);
    this.applyRoving();
  }

  /** 只有停靠点那一行 tabindex=0，别的可聚焦行 -1（方向键、程序聚焦照样到得了） */
  private applyRoving(): void {
    if (!this.roving) return;
    const focusable = (idx: number) => this.mounted.get(idx) instanceof HTMLButtonElement;
    const stop = pickTabStop(this.lastStart, this.lastEnd, this.tabStop, focusable);
    for (const [idx, node] of this.mounted) if (node instanceof HTMLButtonElement) node.tabIndex = idx === stop ? 0 : -1;
  }

  private renderWindow(start: number, end: number, force: boolean, forceAll: boolean): void {
    const win = { start, end };

    // 行是按「下标 + 对象引用」认的，而调用方每次刷新都交新对象：焦点所在的那一行会被拆掉重建，
    // 焦点落回 body，方向键导航走一步就断（任何一次 git status 广播也会触发）。先记下焦点在哪一行，重建完放回去
    const active = document.activeElement;
    let focusedIdx = -1;
    let focusedItem: T | undefined;
    if (force && active instanceof HTMLElement && this.viewport.contains(active)) {
      for (const [idx, node] of this.mounted) {
        if (!node.contains(active)) continue;
        focusedIdx = idx;
        focusedItem = this.mountedItems.get(idx);
        break;
      }
    }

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

    // 3. 焦点所在的行被重建了：放回同一行（不滚动；那一行滚出窗口了就算了）
    if (focusedIdx >= 0 && !this.viewport.contains(document.activeElement)) {
      const idx = rowToRefocus(this.items, focusedIdx, focusedItem, this.keyOf);
      this.mounted.get(idx)?.focus({ preventScroll: true });
    }
  }
}
