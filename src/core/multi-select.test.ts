import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applySelectionClick,
  emptySelection,
  orderedSelectedIds,
  pruneSelection,
  selectAllIds,
} from "./multi-select.ts";

describe("multi-select 列表多选状态机", () => {
  const ids = ["a", "b", "c", "d", "e"];

  it("普通点击单选、⌘/Ctrl 增减、Shift 双向连选与 ⌘+Shift 追加区间", () => {
    let s = emptySelection();
    s = applySelectionClick(s, ids, "b");
    assert.deepEqual(orderedSelectedIds(s, ids), ["b"]);
    assert.equal(s.anchorId, "b");

    // ⌘ 点击增加 d
    s = applySelectionClick(s, ids, "d", { metaKey: true });
    assert.deepEqual(orderedSelectedIds(s, ids), ["b", "d"]);
    assert.equal(s.anchorId, "d");

    // ⌘ 点击再点 b 取消 b
    s = applySelectionClick(s, ids, "b", { ctrlKey: true });
    assert.deepEqual(orderedSelectedIds(s, ids), ["d"]);
    assert.equal(s.anchorId, "b");

    // Shift 连选（反向：从锚点 b 到 e）
    s = applySelectionClick(s, ids, "e", { shiftKey: true });
    assert.deepEqual(orderedSelectedIds(s, ids), ["b", "c", "d", "e"]);
    assert.equal(s.anchorId, "b"); // Shift 保持锚点不变

    // 锚点仍在 b，再 Shift 点 a 改为 [a, b]
    s = applySelectionClick(s, ids, "a", { shiftKey: true });
    assert.deepEqual(orderedSelectedIds(s, ids), ["a", "b"]);

    // ⌘+Shift 保留已有选中并追加区间
    s = applySelectionClick(s, ids, "d", { metaKey: true }); // anchor=d, sel={a,b,d}
    s = applySelectionClick(s, ids, "e", { metaKey: true, shiftKey: true });
    assert.deepEqual(orderedSelectedIds(s, ids), ["a", "b", "d", "e"]);
  });

  it("全选、清空、非法目标忽略与刷新裁剪", () => {
    const all = selectAllIds(ids);
    assert.deepEqual(orderedSelectedIds(all, ids), ids);

    // 不在列表中的 targetId 不破坏原状态
    assert.equal(applySelectionClick(all, ids, "missing"), all);

    // 裁剪已删除项与失效锚点
    const pruned = pruneSelection(all, new Set(["b", "e"]));
    assert.deepEqual(orderedSelectedIds(pruned, ids), ["b", "e"]);
    assert.equal(pruned.anchorId, null);

    // 全有效时原样复用引用
    const same = pruneSelection(pruned, new Set(["b", "e"]));
    assert.equal(same, pruned);
  });
});
