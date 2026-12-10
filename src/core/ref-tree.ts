/**
 * Git 引用树纯逻辑（共用 tree.ts 的路径前缀树与单孩子目录链合并）：
 * - 顶层四个可折叠分组：本地分支、远程分支（先按远程名分）、工作树、Stash，各带真实计数；
 * - 分支名按 `/` 分段成树，单孩子目录链连成一行，折叠目录显示下辖分支数；
 * - 当前分支所在路径默认展开并标出，有上游且领先/落后非零时生成 `↓N ↑M`；
 * - 筛选期间自动临时展开命中路径并统计 `M / N`，清空筛选无损恢复原展开态。
 */
import type { WorkspaceRef, WorkspaceStash, WorkspaceWorktree } from "../sdk/deskmate.ts";
import { shortOid } from "./format.ts";
import { formatWorktreeSummary, partitionRefs } from "./git-view.ts";
import { buildPathTrie, compactTrieChain, type PathTrieNode } from "./tree.ts";

export type RefSectionKey = "local" | "remote" | "worktrees" | "stashes";

export type RefTreeRow =
  | {
      kind: "section";
      id: string;
      section: RefSectionKey;
      label: string;
      count: number;
      matchedCount?: number;
      depth: 0;
      expanded: boolean;
      error?: string;
    }
  | {
      kind: "folder";
      id: string;
      section: "local" | "remote";
      label: string;
      fullPath: string;
      leafCount: number;
      depth: number;
      expanded: boolean;
      compactIds: string[];
      hasCurrent: boolean;
      hasViewing: boolean;
    }
  | {
      kind: "branch";
      id: string;
      section: "local" | "remote";
      label: string;
      fullName: string;
      depth: number;
      ref: WorkspaceRef;
      abLabel?: string;
      viewing: boolean;
    }
  | {
      kind: "worktree";
      id: string;
      label: string;
      subLabel: string;
      depth: 1;
      worktree: WorkspaceWorktree;
      flags: string[];
      viewing: boolean;
    }
  | {
      kind: "stash";
      id: string;
      label: string;
      subLabel: string;
      depth: 1;
      stash: WorkspaceStash;
      viewing: boolean;
    }
  | {
      kind: "notice";
      id: string;
      label: string;
      depth: number;
      tone?: "danger";
    };

export interface RefTreeInput {
  refs: readonly WorkspaceRef[];
  worktrees: readonly WorkspaceWorktree[];
  stashes: readonly WorkspaceStash[];
  expanded: ReadonlySet<string>;
  viewingRowId?: string | null;
  filter?: string;
  refsError?: string;
  wtError?: string;
  stashError?: string;
}

export interface FlattenedRefTree {
  rows: RefTreeRow[];
  totalItems: number;
  matchedItems: number;
  filtering: boolean;
}

export const SECTION_IDS: Record<RefSectionKey, string> = {
  local: "sec:local",
  remote: "sec:remote",
  worktrees: "sec:worktrees",
  stashes: "sec:stashes",
};

/** 仅当有上游且 ahead 或 behind 非零时返回 `↓N ↑M`；都为 0 返回空串。 */
export function formatAheadBehind(ahead?: number, behind?: number): string {
  const a = ahead ?? 0;
  const b = behind ?? 0;
  if (a <= 0 && b <= 0) return "";
  return `↓${b} ↑${a}`;
}

/**
 * 首次加载（无项目记忆）的默认展开集合：
 * 展开「本地分支」及当前分支沿途所有父目录，确保当前分支一眼可见且不被大量远程分支淹没。
 */
export function defaultExpandedRefIds(refs: readonly WorkspaceRef[]): Set<string> {
  const out = new Set<string>([SECTION_IDS.local]);
  const cur = refs.find((r) => !r.remote && r.current);
  if (cur) {
    const parts = cur.name.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
      out.add(`local:${acc}`);
    }
  }
  return out;
}

/** 切换目录或分组的展开态；对单孩子压缩目录链同时展开或折叠整条链，避免点一下只收半截。 */
export function toggleRefNode(
  expanded: Set<string>,
  row: Pick<RefTreeRow, "kind" | "id"> & { compactIds?: readonly string[] },
): boolean {
  if (row.kind !== "section" && row.kind !== "folder") return false;
  const ids = row.kind === "folder" && row.compactIds?.length ? row.compactIds : [row.id];
  const isOpen = expanded.has(row.id);
  if (isOpen) {
    for (const id of ids) expanded.delete(id);
    return false;
  }
  for (const id of ids) expanded.add(id);
  return true;
}

function cmpName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function subtreeHasCurrent(node: PathTrieNode<WorkspaceRef>): boolean {
  if (node.leaves.some((r) => r.current)) return true;
  for (const ch of node.children.values()) if (subtreeHasCurrent(ch)) return true;
  return false;
}

function subtreeHasViewing(node: PathTrieNode<WorkspaceRef>, section: "local" | "remote", viewingRowId: string | null): boolean {
  if (!viewingRowId) return false;
  if (node.leaves.some((r) => `${section}:ref:${r.name}` === viewingRowId)) return true;
  for (const ch of node.children.values()) if (subtreeHasViewing(ch, section, viewingRowId)) return true;
  return false;
}

/**
 * 把分支、工作树、Stash 扁平化为虚拟列表行，并统计真实条数与筛选命中数。
 * 远程分支按远程名（如 `origin`）作为第一级目录，再按 `/` 继续分层。
 */
export function flattenRefTree(input: RefTreeInput): FlattenedRefTree {
  const query = input.filter?.trim().toLowerCase() ?? "";
  const filtering = query.length > 0;
  const viewingRowId = input.viewingRowId ?? null;
  const { local, remote } = partitionRefs(input.refs);

  const matchRef = (r: WorkspaceRef) =>
    !filtering || r.name.toLowerCase().includes(query) || shortOid(r.oid).toLowerCase().includes(query);
  const matchWt = (w: WorkspaceWorktree) =>
    !filtering || w.name.toLowerCase().includes(query) || (w.branch?.toLowerCase().includes(query) ?? false);
  const matchSt = (s: WorkspaceStash) =>
    !filtering || s.subject.toLowerCase().includes(query) || s.ref.toLowerCase().includes(query);

  const filteredLocal = filtering ? local.filter(matchRef) : local;
  const filteredRemote = filtering ? remote.filter(matchRef) : remote;
  const filteredWt = filtering ? input.worktrees.filter(matchWt) : input.worktrees;
  const filteredSt = filtering ? input.stashes.filter(matchSt) : input.stashes;

  const totalItems = local.length + remote.length + input.worktrees.length + input.stashes.length;
  const matchedItems = filteredLocal.length + filteredRemote.length + filteredWt.length + filteredSt.length;
  const rows: RefTreeRow[] = [];

  const appendBranchSection = (
    section: "local" | "remote",
    title: string,
    allRefs: readonly WorkspaceRef[],
    shownRefs: readonly WorkspaceRef[],
  ): void => {
    const secId = SECTION_IDS[section];
    if (filtering && shownRefs.length === 0) return;
    const expanded = filtering ? true : input.expanded.has(secId);
    rows.push({
      kind: "section",
      id: secId,
      section,
      label: title,
      count: allRefs.length,
      ...(filtering ? { matchedCount: shownRefs.length } : {}),
      depth: 0,
      expanded,
      ...(input.refsError ? { error: input.refsError } : {}),
    });
    if (!expanded) return;
    if (input.refsError) {
      rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.refsError}`, depth: 1, tone: "danger" });
      return;
    }
    if (shownRefs.length === 0) {
      rows.push({ kind: "notice", id: `${secId}:empty`, label: section === "local" ? "暂无本地分支" : "暂无远程分支", depth: 1 });
      return;
    }

    const trie = buildPathTrie(section, shownRefs, (r) => r.name.split("/").filter(Boolean));
    const emitNode = (parent: PathTrieNode<WorkspaceRef>, depth: number): void => {
      // 目录在前（含当前分支的目录与普通目录均按字典序稳定排序），叶子分支在后（当前分支置顶）
      const dirs = [...parent.children.values()].sort((a, b) => cmpName(a.name, b.name));
      for (const dir of dirs) {
        const compacted = compactTrieChain(dir);
        const end = compacted.node;
        const fullPath = end.id.slice(section.length + 1);
        const isOpen = filtering ? true : compacted.compactIds.every((id) => input.expanded.has(id));
        rows.push({
          kind: "folder",
          id: end.id,
          section,
          label: compacted.label,
          fullPath,
          leafCount: end.leafCount,
          depth,
          expanded: isOpen,
          compactIds: compacted.compactIds,
          hasCurrent: subtreeHasCurrent(end),
          hasViewing: subtreeHasViewing(end, section, viewingRowId),
        });
        if (isOpen) emitNode(end, depth + 1);
      }

      const leaves = [...parent.leaves].sort((a, b) => (a.current === b.current ? cmpName(a.name, b.name) : a.current ? -1 : 1));
      for (const ref of leaves) {
        const parts = ref.name.split("/");
        const leafLabel = parts[parts.length - 1] ?? ref.name;
        const abLabel = ref.upstream ? formatAheadBehind(ref.ahead, ref.behind) : "";
        const rowId = `${section}:ref:${ref.name}`;
        rows.push({
          kind: "branch",
          id: rowId,
          section,
          label: leafLabel,
          fullName: ref.name,
          depth,
          ref,
          ...(abLabel ? { abLabel } : {}),
          viewing: rowId === viewingRowId,
        });
      }
    };
    emitNode(trie, 1);
  };

  appendBranchSection("local", "本地分支", local, filteredLocal);
  appendBranchSection("remote", "远程分支", remote, filteredRemote);

  // 工作树分组
  if (!filtering || filteredWt.length > 0) {
    const secId = SECTION_IDS.worktrees;
    const expanded = filtering ? true : input.expanded.has(secId);
    rows.push({
      kind: "section", id: secId, section: "worktrees", label: "工作树", count: input.worktrees.length,
      ...(filtering ? { matchedCount: filteredWt.length } : {}), depth: 0, expanded,
      ...(input.wtError ? { error: input.wtError } : {}),
    });
    if (expanded) {
      if (input.wtError) rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.wtError}`, depth: 1, tone: "danger" });
      else if (filteredWt.length === 0) rows.push({ kind: "notice", id: `${secId}:empty`, label: "暂无工作树", depth: 1 });
      else for (const wt of filteredWt) {
        const summary = formatWorktreeSummary(wt);
        const rowId = `wt:${wt.name}:${wt.head ?? ""}`;
        rows.push({
          kind: "worktree",
          id: rowId,
          label: summary.title,
          subLabel: wt.name,
          depth: 1,
          worktree: wt,
          flags: summary.flags,
          viewing: rowId === viewingRowId,
        });
      }
    }
  }

  // Stash 分组
  if (!filtering || filteredSt.length > 0) {
    const secId = SECTION_IDS.stashes;
    const expanded = filtering ? true : input.expanded.has(secId);
    rows.push({
      kind: "section", id: secId, section: "stashes", label: "Stash", count: input.stashes.length,
      ...(filtering ? { matchedCount: filteredSt.length } : {}), depth: 0, expanded,
      ...(input.stashError ? { error: input.stashError } : {}),
    });
    if (expanded) {
      if (input.stashError) rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.stashError}`, depth: 1, tone: "danger" });
      else if (filteredSt.length === 0) rows.push({ kind: "notice", id: `${secId}:empty`, label: "暂无 Stash 记录", depth: 1 });
      else for (const st of filteredSt) {
        const rowId = `stash:${st.ref}:${st.oid}`;
        rows.push({
          kind: "stash",
          id: rowId,
          label: st.ref,
          subLabel: st.subject,
          depth: 1,
          stash: st,
          viewing: rowId === viewingRowId,
        });
      }
    }
  }

  return { rows, totalItems, matchedItems, filtering };
}
