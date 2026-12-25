/**
 * Git 引用树纯逻辑（照 GoLand 布局，共用 tree.ts 的路径前缀树与单孩子合并）：
 * - 顶行固定「HEAD (当前分支)」；
 * - 四节可折叠分组：本地、远程（先按远程名分，默认分支标星）、工作树、Stash；
 * - 落后 / 领先按 GoLand 写法输出 `↙ N`、`↗ M`；
 * - 严格区分当前检出（ref.current）、正在看历史（viewing）、多选（selected）与写操作进行中（busy）。
 */
import type { WorkspaceRef, WorkspaceStash, WorkspaceWorktree } from "../sdk/deskmate.ts";
import { shortOid } from "./format.ts";
import { formatWorktreeSummary, partitionRefs } from "./git-view.ts";
import { buildPathTrie, compactTrieChain, type PathTrieNode } from "./tree.ts";

export type RefSectionKey = "local" | "remote" | "worktrees" | "stashes";

export const HEAD_ROW_ID = "head:current";

export type RefTreeRow =
  | {
      kind: "head";
      id: typeof HEAD_ROW_ID;
      label: string;
      currentBranch?: string;
      depth: 0;
      viewing: boolean;
      busy: boolean;
    }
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
      aheadCount: number;
      behindCount: number;
      starred: boolean;
      viewing: boolean;
      selected: boolean;
      busy: boolean;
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
  currentBranchLabel?: string;
  viewingRowId?: string | null;
  viewingIsCurrent?: boolean;
  selectedRowIds?: ReadonlySet<string>;
  busyBranches?: ReadonlySet<string>;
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
  /** 全部可展开分组与目录节点 ID（用于工具列「全部展开」） */
  allExpandableIds: string[];
}

export const SECTION_IDS: Record<RefSectionKey, string> = {
  local: "sec:local",
  remote: "sec:remote",
  worktrees: "sec:worktrees",
  stashes: "sec:stashes",
};

/** 照 GoLand 写法返回落后/领先标记：`↙ N`、`↗ M` 或两者并用；全为 0 返回空串。 */
export function formatAheadBehind(ahead?: number, behind?: number): string {
  const a = ahead ?? 0;
  const b = behind ?? 0;
  const parts: string[] = [];
  if (b > 0) parts.push(`↙ ${b}`);
  if (a > 0) parts.push(`↗ ${a}`);
  return parts.join(" ");
}

/** 识别每个远端的默认分支（优先 main，其次 master）用于标星。 */
function findStarredRemoteBranches(remoteRefs: readonly WorkspaceRef[]): Set<string> {
  const byRemote = new Map<string, WorkspaceRef[]>();
  for (const r of remoteRefs) {
    const slash = r.name.indexOf("/");
    if (slash <= 0) continue;
    const remote = r.name.slice(0, slash);
    let list = byRemote.get(remote);
    if (!list) {
      list = [];
      byRemote.set(remote, list);
    }
    list.push(r);
  }
  const starred = new Set<string>();
  for (const [remote, list] of byRemote) {
    const main = list.find((r) => r.name === `${remote}/main`);
    if (main) { starred.add(main.name); continue; }
    const master = list.find((r) => r.name === `${remote}/master`);
    if (master) starred.add(master.name);
  }
  return starred;
}

/**
 * 首次加载（无项目记忆）的默认展开集合：
 * 展开「本地」、当前分支沿途目录及「远程」首层（不含大量深层分支），一眼像 GoLand 一样清爽。
 */
export function defaultExpandedRefIds(refs: readonly WorkspaceRef[]): Set<string> {
  const out = new Set<string>([SECTION_IDS.local, SECTION_IDS.remote]);
  const cur = refs.find((r) => !r.remote && r.current);
  if (cur) {
    const parts = cur.name.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
      out.add(`local:${acc}`);
    }
  }
  const firstRemote = refs.find((r) => r.remote);
  if (firstRemote) {
    const remoteName = firstRemote.name.split("/")[0];
    if (remoteName) out.add(`remote:${remoteName}`);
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
  // 和画的时候一个口径：整条链都展开着才算开着。只看链尾的话，存下来的展开状态里只剩链尾时
  // 行画成收起、点一下却被当成展开着去收，要点第二下才开
  const isOpen = ids.every((id) => expanded.has(id));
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
 * 把 HEAD 行、本地/远程分支、工作树、Stash 扁平化为虚拟列表行，并统计真实条数与筛选命中数。
 */
export function flattenRefTree(input: RefTreeInput): FlattenedRefTree {
  const query = input.filter?.trim().toLowerCase() ?? "";
  const filtering = query.length > 0;
  const viewingRowId = input.viewingRowId ?? null;
  const selectedIds = input.selectedRowIds ?? new Set<string>();
  const busySet = input.busyBranches ?? new Set<string>();
  const { local, remote } = partitionRefs(input.refs);
  const starredRemote = findStarredRemoteBranches(remote);

  const curLocal = local.find((r) => r.current);
  const currentBranch = curLocal?.name ?? input.currentBranchLabel;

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
  const allExpandableIds: string[] = [SECTION_IDS.local, SECTION_IDS.remote, SECTION_IDS.worktrees, SECTION_IDS.stashes];

  // 顶行固定：HEAD (当前分支)
  if (!filtering) {
    rows.push({
      kind: "head",
      id: HEAD_ROW_ID,
      label: "HEAD (当前分支)",
      ...(currentBranch ? { currentBranch } : {}),
      depth: 0,
      viewing: Boolean(input.viewingIsCurrent),
      busy: Boolean(currentBranch && busySet.has(currentBranch)),
    });
  }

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

    const trie = buildPathTrie(section, shownRefs, (r) => r.name.split("/").filter(Boolean));
    const emitNode = (parent: PathTrieNode<WorkspaceRef>, depth: number, visible: boolean): void => {
      // 照 GoLand：同级直接分支（如 main / origin/main）排在子目录之前，一眼可见
      if (visible && parent.leaves.length > 0) {
        const leaves = [...parent.leaves].sort((a, b) => {
          if (a.current !== b.current) return a.current ? -1 : 1;
          const aStar = starredRemote.has(a.name);
          const bStar = starredRemote.has(b.name);
          if (aStar !== bStar) return aStar ? -1 : 1;
          return cmpName(a.name, b.name);
        });
        for (const ref of leaves) {
          const parts = ref.name.split("/");
          const leafLabel = parts[parts.length - 1] ?? ref.name;
          const aheadCount = ref.upstream ? (ref.ahead ?? 0) : 0;
          const behindCount = ref.upstream ? (ref.behind ?? 0) : 0;
          const abLabel = formatAheadBehind(aheadCount, behindCount);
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
            aheadCount,
            behindCount,
            starred: starredRemote.has(ref.name),
            viewing: rowId === viewingRowId,
            selected: selectedIds.has(rowId),
            busy: !ref.remote && busySet.has(ref.name),
          });
        }
      }

      const dirs = [...parent.children.values()].sort((a, b) => cmpName(a.name, b.name));
      for (const dir of dirs) {
        const compacted = compactTrieChain(dir);
        const end = compacted.node;
        for (const id of compacted.compactIds) allExpandableIds.push(id);
        const fullPath = end.id.slice(section.length + 1);
        const isOpen = filtering ? true : compacted.compactIds.every((id) => input.expanded.has(id));
        if (visible) {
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
        }
        emitNode(end, depth + 1, visible && isOpen);
      }
    };

    if (!expanded) {
      emitNode(trie, 1, false);
      return;
    }
    if (input.refsError) {
      rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.refsError}`, depth: 1, tone: "danger" });
      return;
    }
    if (shownRefs.length === 0) {
      rows.push({ kind: "notice", id: `${secId}:empty`, label: section === "local" ? "暂无本地分支" : "暂无远程分支", depth: 1 });
      return;
    }
    emitNode(trie, 1, true);
  };

  appendBranchSection("local", "本地", local, filteredLocal);
  appendBranchSection("remote", "远程", remote, filteredRemote);

  // 工作树分组（默认折叠，保留全部工作树只读历史能力）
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
          kind: "worktree", id: rowId, label: summary.title, subLabel: wt.name, depth: 1,
          worktree: wt, flags: summary.flags, viewing: rowId === viewingRowId,
        });
      }
    }
  }

  // Stash 分组（默认折叠，点击可在右侧看暂存改动文件树）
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
          kind: "stash", id: rowId, label: st.ref, subLabel: st.subject, depth: 1,
          stash: st, viewing: rowId === viewingRowId,
        });
      }
    }
  }

  return { rows, totalItems, matchedItems, filtering, allExpandableIds };
}
