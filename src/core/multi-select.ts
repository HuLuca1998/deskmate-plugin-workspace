/**
 * 列表多选状态机（纯函数，无 DOM 依赖）：
 * - 分支树与提交列表共用同一套 ⌘/Ctrl 增减、Shift 连选、⌘A 全选与 Esc 清空规则；
 * - 选中状态仅留内存、不写持久化，刷新后按当前可见/有效项裁剪。
 */

export interface MultiSelectState {
  readonly selectedIds: ReadonlySet<string>;
  readonly anchorId: string | null;
}

export interface ClickModifiers {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}

export function emptySelection(): MultiSelectState {
  return { selectedIds: new Set(), anchorId: null };
}

export function singleSelection(id: string): MultiSelectState {
  return { selectedIds: new Set([id]), anchorId: id };
}

/**
 * 响应列表项点击：
 * - 普通点击：单选目标并设为锚点；
 * - ⌘ / Ctrl 点击：在已有集合里增删目标并更新锚点；
 * - Shift 点击：在 orderedIds 中选取 [anchor, target] 闭区间（若同时按 ⌘/Ctrl 则并入原集合），保持锚点不变。
 */
export function applySelectionClick(
  state: MultiSelectState,
  orderedIds: readonly string[],
  targetId: string,
  mods: ClickModifiers = {},
): MultiSelectState {
  if (!orderedIds.includes(targetId)) return state;
  const toggle = Boolean(mods.metaKey || mods.ctrlKey);
  const range = Boolean(mods.shiftKey);

  if (range) {
    const anchor =
      state.anchorId && orderedIds.includes(state.anchorId)
        ? state.anchorId
        : (orderedIds.find((id) => state.selectedIds.has(id)) ?? targetId);
    const aIdx = orderedIds.indexOf(anchor);
    const tIdx = orderedIds.indexOf(targetId);
    const start = Math.min(aIdx, tIdx);
    const end = Math.max(aIdx, tIdx);
    const next = toggle ? new Set(state.selectedIds) : new Set<string>();
    for (let i = start; i <= end; i++) {
      const id = orderedIds[i];
      if (id !== undefined) next.add(id);
    }
    return { selectedIds: next, anchorId: anchor };
  }

  if (toggle) {
    const next = new Set(state.selectedIds);
    if (next.has(targetId)) next.delete(targetId);
    else next.add(targetId);
    return { selectedIds: next, anchorId: targetId };
  }

  return singleSelection(targetId);
}

/** ⌘A 在当前列表里全选。 */
export function selectAllIds(orderedIds: readonly string[]): MultiSelectState {
  return {
    selectedIds: new Set(orderedIds),
    anchorId: orderedIds[0] ?? null,
  };
}

/** 列表刷新或筛选后移除已不存在的选中项。 */
export function pruneSelection(
  state: MultiSelectState,
  validIds: ReadonlySet<string>,
): MultiSelectState {
  if (state.selectedIds.size === 0 && state.anchorId === null) return state;
  let changed = false;
  const next = new Set<string>();
  for (const id of state.selectedIds) {
    if (validIds.has(id)) next.add(id);
    else changed = true;
  }
  const anchor = state.anchorId && validIds.has(state.anchorId) ? state.anchorId : null;
  if (!changed && anchor === state.anchorId) return state;
  return { selectedIds: next, anchorId: anchor };
}

/** 按列表展示顺序返回当前已选中的所有 ID。 */
export function orderedSelectedIds(
  state: MultiSelectState,
  orderedIds: readonly string[],
): string[] {
  if (state.selectedIds.size === 0) return [];
  return orderedIds.filter((id) => state.selectedIds.has(id));
}
