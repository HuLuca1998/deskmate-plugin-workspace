/**
 * 虚拟列表的方向键导航（提交列表、变更文件树、改动列表共用；文件树和分支树有自己多出来的键，但走的是同一个算法）。
 * 行是按钮：Enter / 空格本来就等于点击，这里只管在行之间移动和目录的展开收起。
 * 配合 VirtualList 的 roving：整个列表一个 Tab 停靠点，进来以后用 ↑ ↓ Home End PageUp PageDown 走。
 */
import { computeTreeKeyActionAt, type NavigableTreeRow } from "../core/tree.ts";
import type { VirtualList } from "./virtual-list.ts";

/** 当前键盘焦点在列表的哪一行；不在列表里回 -1 */
export function focusedRowIndex(listEl: HTMLElement): number {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("[data-vidx]") : null;
  if (!active || !listEl.contains(active)) return -1;
  const idx = Number(active.dataset.vidx);
  return Number.isInteger(idx) ? idx : -1;
}

export function bindListKeys<T>(
  listEl: HTMLElement,
  o: {
    list: () => VirtualList<T> | null;
    count: () => number;
    rowAt: (index: number) => NavigableTreeRow | undefined;
    /** 目录行按 → / ←：展开或收起（没有可展开的行就不用给） */
    onToggle?: (index: number) => void;
  },
): () => void {
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const idx = focusedRowIndex(listEl);
    const vlist = o.list();
    if (idx < 0 || !vlist) return;
    const pageSize = Math.max(1, Math.floor(listEl.clientHeight / 26) - 1);
    const action = computeTreeKeyActionAt(o.count(), o.rowAt, idx, ev.key, pageSize);
    // activate 留给按钮自己的点击
    if (!action || action.type === "activate") return;
    ev.preventDefault();
    if (action.type === "focus") vlist.focusIndex(action.index);
    else o.onToggle?.(action.index);
  };
  listEl.addEventListener("keydown", onKeyDown);
  return () => listEl.removeEventListener("keydown", onKeyDown);
}
