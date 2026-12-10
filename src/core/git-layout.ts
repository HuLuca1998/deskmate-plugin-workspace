/**
 * Git 视图布局尺寸持久化、分隔缝范围约束、提交筛选与绝对时间格式化（纯函数，无 DOM 依赖）。
 */
import type { WorkspaceCommit, WorkspaceRef } from "../sdk/deskmate.ts";

export const GIT_LAYOUT_STATE_KEY = "gitLayoutByProject";

export const REFS_WIDTH_MIN = 160;
export const REFS_WIDTH_MAX = 420;
export const REFS_WIDTH_DEFAULT = 216;

export const RIGHT_WIDTH_MIN = 230;
export const RIGHT_WIDTH_MAX = 560;
export const RIGHT_WIDTH_DEFAULT = 330;

export const DETAIL_SPLIT_MIN = 0.25;
export const DETAIL_SPLIT_MAX = 0.82;
export const DETAIL_SPLIT_DEFAULT = 0.58;

export interface GitLayoutState {
  refsWidth: number;
  rightWidth: number;
  detailSplit: number;
  refsCollapsed: boolean;
  detailCollapsed: boolean;
}

export function defaultGitLayout(): GitLayoutState {
  return {
    refsWidth: REFS_WIDTH_DEFAULT,
    rightWidth: RIGHT_WIDTH_DEFAULT,
    detailSplit: DETAIL_SPLIT_DEFAULT,
    refsCollapsed: false,
    detailCollapsed: false,
  };
}

export function clampNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

export function parseGitLayoutState(raw: unknown): GitLayoutState {
  const def = defaultGitLayout();
  if (!raw || typeof raw !== "object") return def;
  const o = raw as Record<string, unknown>;
  return {
    refsWidth:
      typeof o.refsWidth === "number" && Number.isFinite(o.refsWidth)
        ? Math.round(clampNumber(o.refsWidth, REFS_WIDTH_MIN, REFS_WIDTH_MAX))
        : def.refsWidth,
    rightWidth:
      typeof o.rightWidth === "number" && Number.isFinite(o.rightWidth)
        ? Math.round(clampNumber(o.rightWidth, RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX))
        : def.rightWidth,
    detailSplit:
      typeof o.detailSplit === "number" && Number.isFinite(o.detailSplit)
        ? Number(clampNumber(o.detailSplit, DETAIL_SPLIT_MIN, DETAIL_SPLIT_MAX).toFixed(3))
        : def.detailSplit,
    refsCollapsed: o.refsCollapsed === true,
    detailCollapsed: o.detailCollapsed === true,
  };
}

/** 按可用容器宽度收敛左右两栏尺寸，保证中间提交列表始终至少留出 minMidWidth（避免挤爆）。 */
export function resolveEffectiveWidths(
  layout: GitLayoutState,
  containerWidth: number,
  toolbarWidth = 28,
  minMidWidth = 240,
): { refsWidth: number; rightWidth: number } {
  const avail = Math.max(0, containerWidth - toolbarWidth);
  const wantRefs = layout.refsCollapsed ? 0 : layout.refsWidth;
  const wantRight = layout.rightWidth;
  const maxSide = Math.max(0, avail - minMidWidth);
  if (wantRefs + wantRight <= maxSide) {
    return { refsWidth: wantRefs, rightWidth: wantRight };
  }
  if (wantRefs === 0) {
    return { refsWidth: 0, rightWidth: Math.max(180, Math.min(wantRight, maxSide)) };
  }
  const scale = maxSide / (wantRefs + wantRight);
  const refsWidth = Math.max(150, Math.floor(wantRefs * scale));
  const rightWidth = Math.max(190, Math.floor(wantRight * scale));
  return { refsWidth, rightWidth };
}

/** 过滤已加载提交列表：同时匹配提交说明、作者、邮箱与提交号（大小写不敏感）。 */
export function filterLoadedCommits(
  commits: readonly WorkspaceCommit[],
  rawQuery: string,
): WorkspaceCommit[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...commits];
  return commits.filter(
    (c) =>
      c.subject.toLowerCase().includes(q) ||
      c.oid.toLowerCase().startsWith(q) ||
      c.oid.toLowerCase().includes(q) ||
      c.author.toLowerCase().includes(q) ||
      c.email.toLowerCase().includes(q),
  );
}

/** 按提交 OID 建立「该提交指向哪些分支」索引，供提交行内渲染分支标签小牌（零额外 git 调用）。 */
export function indexRefsByOid(refs: readonly WorkspaceRef[]): Map<string, WorkspaceRef[]> {
  const map = new Map<string, WorkspaceRef[]>();
  for (const r of refs) {
    if (!r.oid) continue;
    let bucket = map.get(r.oid);
    if (!bucket) {
      bucket = [];
      map.set(r.oid, bucket);
    }
    bucket.push(r);
  }
  // 本地当前分支最前，其次本地分支，其次远程分支
  for (const bucket of map.values()) {
    bucket.sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      if (a.remote !== b.remote) return a.remote ? 1 : -1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }
  return map;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** 照 GoLand 表格时间列输出固定宽度的 `YYYY/MM/DD HH:mm`（等宽对齐，悬停再看相对时间）。 */
export function formatCommitTimestamp(unixSec: number): string {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return "";
  const d = new Date(unixSec * 1000);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
