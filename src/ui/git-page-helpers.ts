/**
 * Git 页面轻量辅助工具（水平分隔缝拖拽、骨架屏、右键菜单目标映射）：
 * 拆分以保持 git-page.ts 简洁可读且单文件 ≤ 500 行。
 */
import { historyTargetFromRef, historyTargetFromWorktree, type HistoryTarget } from "../core/branch-history.ts";
import { buildRefContextMenu, type RefContextTarget } from "../core/git-actions.ts";
import {
  clampNumber, REFS_WIDTH_MAX, REFS_WIDTH_MIN, resolveEffectiveWidths, RIGHT_WIDTH_MAX, RIGHT_WIDTH_MIN,
  type GitLayoutState,
} from "../core/git-layout.ts";
import type { WorkspaceStash } from "../sdk/deskmate.ts";
import type { ActionRefMenuItem, GitContextMenu } from "./git-context-menu.ts";
import type { RefContextMenuEvent } from "./git-ref-tree.ts";
import { el, iconButton } from "./icons.ts";
import { buildStateView } from "./page-runtime.ts";

/** 构建窄屏顶栏两段切换按钮。 */
function makeNarrowTab(label: string, onClick: () => void) {
  const btn = Object.assign(el("button", "seg-btn"), { type: "button" });
  btn.setAttribute("role", "tab");
  const badge = Object.assign(el("span", "seg-count mono"), { hidden: true });
  btn.append(el("span", "", label), badge);
  btn.addEventListener("click", onClick);
  return {
    btn,
    set: (active: boolean, text: string) => {
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
      badge.textContent = text;
      badge.hidden = !text;
    },
  };
}

/**
 * 构建窄屏顶栏（仅 < 640px 显示：日志 | 分支两段切换 + 更新 / 推送 + 刷新）。
 * 窄屏时左边那列工具整个藏掉了，以前「更新」「推送」只剩分支行的右键菜单——触屏和不知道右键的人就找不到了。
 */
export function createNarrowBar(opts: {
  onSelectLog: () => void;
  onSelectRefs: () => void;
  onUpdate: () => void;
  onPush: () => void;
  onRefresh: () => void;
}) {
  const bar = el("header", "view-bar narrow-bar");
  const seg = el("div", "seg-bar");
  seg.setAttribute("role", "tablist");
  const logTab = makeNarrowTab("日志", opts.onSelectLog);
  const refsTab = makeNarrowTab("分支", opts.onSelectRefs);
  seg.append(logTab.btn, refsTab.btn);
  const updateBtn = iconButton("download", "更新（仅快进）", opts.onUpdate);
  const pushBtn = iconButton("upload", "推送…", opts.onPush);
  const actions = el("div", "view-bar-actions");
  actions.append(updateBtn, pushBtn, iconButton("refresh", "刷新 Git 状态、分支与提交历史", opts.onRefresh));
  bar.append(seg, actions);
  /** 和左边工具列的更新 / 推送一个口径：不能写时不露，没有目标或正忙时置灰，说明写清楚动的是谁 */
  const syncWrite = (w: { canWrite: boolean; updateTargetLabel: string | null; pushTargetLabel: string | null; busy: boolean }) => {
    updateBtn.hidden = pushBtn.hidden = !w.canWrite;
    if (!w.canWrite) return;
    updateBtn.disabled = w.busy || !w.updateTargetLabel;
    pushBtn.disabled = w.busy || !w.pushTargetLabel;
    const u = w.updateTargetLabel ? `更新 ${w.updateTargetLabel}（仅快进）` : "请先选中本地分支再更新";
    const p = w.pushTargetLabel ? `推送 ${w.pushTargetLabel}…（可在确认框中选强制推送）` : "仅单选本地分支时可推送";
    updateBtn.title = u; updateBtn.setAttribute("aria-label", u);
    pushBtn.title = p; pushBtn.setAttribute("aria-label", p);
  };
  return { bar, logTab, refsTab, syncWrite };
}

/** 构建出错状态卡（含一键重试按钮）。 */
export function buildGitErrorView(title: string, desc: string, onRetry: () => void): HTMLElement {
  return buildStateView({
    iconName: "alert",
    tone: "danger",
    title,
    desc,
    extra: [iconButton("refresh", `重试${title}`, onRetry)],
  });
}

/** 构建非 Git 仓库提示卡。 */
export function buildNotRepoView(): HTMLElement {
  return buildStateView({
    iconName: "git-branch",
    tone: "warn",
    title: "当前项目不是 Git 仓库",
    desc: "该目录不在任何 Git 工作树中，无法读取分支、改动与提交历史。",
  });
}

/** 构建三栏加载骨架节点。 */
export function buildGitSkeleton(): HTMLElement {
  const wrapEl = el("div", "skel-body");
  for (const colWidths of [[54, 72, 62], [68, 52, 76], [48, 64, 58]]) {
    const col = el("div", "skel-col");
    for (const w of colWidths) {
      col.appendChild(Object.assign(el("span", "skel-line"), { style: `width:${w}%` }));
    }
    wrapEl.appendChild(col);
  }
  return wrapEl;
}

/** 创建并绑定左右可拖拽分隔缝（指针捕获 + 范围裁剪 + 松手持久化）。 */
export function createHorizontalSplitter(opts: {
  side: "left" | "right";
  title: string;
  getLayout: () => GitLayoutState;
  setLayout: (next: GitLayoutState) => void;
  onApply: () => void;
  onCommit: () => void;
}): HTMLElement {
  const splitter = Object.assign(el("div", "h-splitter"), { title: opts.title });
  splitter.setAttribute("role", "separator");
  splitter.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    splitter.setPointerCapture(ev.pointerId);
    splitter.classList.add("is-dragging");
    const startX = ev.clientX;
    const init = opts.getLayout();
    const startVal = opts.side === "left" ? init.refsWidth : init.rightWidth;
    const onMove = (e: PointerEvent) => {
      const dx = e.clientX - startX;
      const cur = opts.getLayout();
      opts.setLayout(
        opts.side === "left"
          ? { ...cur, refsWidth: Math.round(clampNumber(startVal + dx, REFS_WIDTH_MIN, REFS_WIDTH_MAX)) }
          : { ...cur, rightWidth: Math.round(clampNumber(startVal - dx, RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX)) },
      );
      opts.onApply();
    };
    // 触控被系统取消时不会有 pointerup：一起听 pointercancel，不然这两个监听就留在 window 上了
    const onUp = () => {
      splitter.classList.remove("is-dragging");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      opts.onCommit();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  });
  return splitter;
}

/** 将分支树右键事件映射为纯菜单项并弹出上下文菜单。 */
export function showRefTreeContextMenu(opts: {
  menu: GitContextMenu;
  ev: RefContextMenuEvent;
  currentLocalBranch: string | null;
  isViewingForeign: boolean;
  canBrowseHistory: boolean;
  canWrite: boolean;
  isSubdir: boolean;
  onAction: (action: ActionRefMenuItem, row: RefContextMenuEvent["row"]) => void;
}): void {
  const { row } = opts.ev;
  let target: RefContextTarget;
  if (row.kind === "head") {
    target = {
      kind: "head",
      ...(opts.currentLocalBranch ? { currentBranch: opts.currentLocalBranch } : {}),
      isViewingForeign: opts.isViewingForeign,
    };
  } else if (row.kind === "branch") target = { kind: "branch", ref: row.ref };
  else if (row.kind === "folder") target = { kind: "folder", id: row.id, expanded: row.expanded };
  else if (row.kind === "section") target = { kind: "section", id: row.id, expanded: row.expanded };
  else if (row.kind === "worktree") {
    target = {
      kind: "worktree",
      name: row.worktree.name,
      canViewHistory: historyTargetFromWorktree(row.worktree) !== "unavailable",
    };
  } else if (row.kind === "stash") target = { kind: "stash", ref: row.stash.ref, oid: row.stash.oid };
  else return;

  const items = buildRefContextMenu({
    target,
    selectedLocalBranches: opts.ev.selectedLocalBranches,
    inMultiSelection: opts.ev.inMultiSelection,
    canBrowseHistory: opts.canBrowseHistory,
    canWrite: opts.canWrite,
    isSubdir: opts.isSubdir,
  });
  if (items.length === 0) return;
  opts.menu.open({
    items,
    x: opts.ev.x,
    y: opts.ev.y,
    returnFocusEl: opts.ev.returnFocusEl,
    onSelect: (action) => opts.onAction(action, row),
  });
}

/** 按当前布局模式与容器宽度分配左分支树、右详情栏与分隔缝显隐。 */
export function applyGitPaneSizes(opts: {
  layoutMode: "wide" | "medium" | "narrow";
  viewportWidth: number;
  narrowTab: "log" | "refs";
  layout: GitLayoutState;
  refsCol: HTMLElement;
  inspectorEl: HTMLElement;
  leftSplitter: HTMLElement;
  rightSplitter: HTMLElement;
}): void {
  const { layoutMode, viewportWidth, narrowTab, layout, refsCol, inspectorEl, leftSplitter, rightSplitter } = opts;
  if (layoutMode === "wide") {
    const eff = resolveEffectiveWidths(layout, viewportWidth);
    refsCol.style.width = `${eff.refsWidth}px`;
    inspectorEl.style.width = `${eff.rightWidth}px`;
  } else if (layoutMode === "medium") {
    const refsW = layout.refsCollapsed ? 0 : Math.min(layout.refsWidth, Math.floor(viewportWidth * 0.36));
    refsCol.style.width = `${refsW}px`;
    inspectorEl.style.width = "";
  } else {
    refsCol.style.width = "";
    inspectorEl.style.width = "";
  }
  const hideRefs = layoutMode === "narrow" ? narrowTab !== "refs" : layout.refsCollapsed;
  refsCol.hidden = hideRefs;
  leftSplitter.hidden = layoutMode === "narrow" || hideRefs;
  rightSplitter.hidden = layoutMode !== "wide";
}

/** 分发分支树右键菜单点击事件。 */
export function dispatchRefMenuAction(
  action: ActionRefMenuItem,
  row: RefContextMenuEvent["row"],
  handlers: {
    switchTarget: (t: HistoryTarget | null) => void;
    selectStash: (s: WorkspaceStash) => void;
    runUpdate: (branches: readonly string[]) => void;
    runPush: (branch: string) => void;
    toggleNode: (row: RefContextMenuEvent["row"]) => void;
    expandAll: () => void;
    collapseAll: () => void;
    clearSelection: () => void;
  },
): void {
  if (action.id === "return-head") { handlers.switchTarget(null); return; }
  if (action.id === "view-history") {
    if (row.kind === "branch") handlers.switchTarget(historyTargetFromRef(row.ref));
    else if (row.kind === "worktree") { const t = historyTargetFromWorktree(row.worktree); if (t !== "unavailable") handlers.switchTarget(t); }
    return;
  }
  if (action.id === "view-stash" && row.kind === "stash") handlers.selectStash(row.stash);
  else if (action.id === "update-branches" && action.branches?.length) handlers.runUpdate(action.branches);
  else if (action.id === "push-branch" && action.branch) handlers.runPush(action.branch);
  else if (action.id === "toggle-node") handlers.toggleNode(row);
  else if (action.id === "expand-all") handlers.expandAll();
  else if (action.id === "collapse-all") handlers.collapseAll();
  else if (action.id === "clear-selection") handlers.clearSelection();
}

/**
 * 把性能采样和测试用的控制钩子挂到全局对象上。采样（只读的行数）一直挂；
 * 控制钩子里有直接发起更新、推送的入口，只在本地仿真宿主里挂（它会往页面里放 __DESKMATE_DEV_CONNECT__）——
 * 以前无条件进了正式包，等于留了一条绕过界面直接发起推送的口子。
 */
export function registerGitDebugHooks(opts: {
  getMetrics: () => Record<string, unknown>;
  ctrl: Record<string, unknown>;
}): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g.__WORKSPACE_METRICS__ = opts.getMetrics;
  if (typeof g.__DESKMATE_DEV_CONNECT__ === "function") g.__GIT_TEST_CTRL__ = opts.ctrl;
}
