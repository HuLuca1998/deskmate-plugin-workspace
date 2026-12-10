import { shortOid } from "./format.js";
import { formatWorktreeSummary, partitionRefs } from "./git-view.js";
import { buildPathTrie, compactTrieChain } from "./tree.js";
export const SECTION_IDS = {
    local: "sec:local",
    remote: "sec:remote",
    worktrees: "sec:worktrees",
    stashes: "sec:stashes",
};
/** 仅当有上游且 ahead 或 behind 非零时返回 `↓N ↑M`；都为 0 返回空串。 */
export function formatAheadBehind(ahead, behind) {
    const a = ahead ?? 0;
    const b = behind ?? 0;
    if (a <= 0 && b <= 0)
        return "";
    return `↓${b} ↑${a}`;
}
/**
 * 首次加载（无项目记忆）的默认展开集合：
 * 展开「本地分支」及当前分支沿途所有父目录，确保当前分支一眼可见且不被大量远程分支淹没。
 */
export function defaultExpandedRefIds(refs) {
    const out = new Set([SECTION_IDS.local]);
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
export function toggleRefNode(expanded, row) {
    if (row.kind !== "section" && row.kind !== "folder")
        return false;
    const ids = row.kind === "folder" && row.compactIds?.length ? row.compactIds : [row.id];
    const isOpen = expanded.has(row.id);
    if (isOpen) {
        for (const id of ids)
            expanded.delete(id);
        return false;
    }
    for (const id of ids)
        expanded.add(id);
    return true;
}
function cmpName(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
function subtreeHasCurrent(node) {
    if (node.leaves.some((r) => r.current))
        return true;
    for (const ch of node.children.values())
        if (subtreeHasCurrent(ch))
            return true;
    return false;
}
function subtreeHasViewing(node, section, viewingRowId) {
    if (!viewingRowId)
        return false;
    if (node.leaves.some((r) => `${section}:ref:${r.name}` === viewingRowId))
        return true;
    for (const ch of node.children.values())
        if (subtreeHasViewing(ch, section, viewingRowId))
            return true;
    return false;
}
/**
 * 把分支、工作树、Stash 扁平化为虚拟列表行，并统计真实条数与筛选命中数。
 * 远程分支按远程名（如 `origin`）作为第一级目录，再按 `/` 继续分层。
 */
export function flattenRefTree(input) {
    const query = input.filter?.trim().toLowerCase() ?? "";
    const filtering = query.length > 0;
    const viewingRowId = input.viewingRowId ?? null;
    const { local, remote } = partitionRefs(input.refs);
    const matchRef = (r) => !filtering || r.name.toLowerCase().includes(query) || shortOid(r.oid).toLowerCase().includes(query);
    const matchWt = (w) => !filtering || w.name.toLowerCase().includes(query) || (w.branch?.toLowerCase().includes(query) ?? false);
    const matchSt = (s) => !filtering || s.subject.toLowerCase().includes(query) || s.ref.toLowerCase().includes(query);
    const filteredLocal = filtering ? local.filter(matchRef) : local;
    const filteredRemote = filtering ? remote.filter(matchRef) : remote;
    const filteredWt = filtering ? input.worktrees.filter(matchWt) : input.worktrees;
    const filteredSt = filtering ? input.stashes.filter(matchSt) : input.stashes;
    const totalItems = local.length + remote.length + input.worktrees.length + input.stashes.length;
    const matchedItems = filteredLocal.length + filteredRemote.length + filteredWt.length + filteredSt.length;
    const rows = [];
    const appendBranchSection = (section, title, allRefs, shownRefs) => {
        const secId = SECTION_IDS[section];
        if (filtering && shownRefs.length === 0)
            return;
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
        if (!expanded)
            return;
        if (input.refsError) {
            rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.refsError}`, depth: 1, tone: "danger" });
            return;
        }
        if (shownRefs.length === 0) {
            rows.push({ kind: "notice", id: `${secId}:empty`, label: section === "local" ? "暂无本地分支" : "暂无远程分支", depth: 1 });
            return;
        }
        const trie = buildPathTrie(section, shownRefs, (r) => r.name.split("/").filter(Boolean));
        const emitNode = (parent, depth) => {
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
                if (isOpen)
                    emitNode(end, depth + 1);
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
            if (input.wtError)
                rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.wtError}`, depth: 1, tone: "danger" });
            else if (filteredWt.length === 0)
                rows.push({ kind: "notice", id: `${secId}:empty`, label: "暂无工作树", depth: 1 });
            else
                for (const wt of filteredWt) {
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
            if (input.stashError)
                rows.push({ kind: "notice", id: `${secId}:err`, label: `读取失败：${input.stashError}`, depth: 1, tone: "danger" });
            else if (filteredSt.length === 0)
                rows.push({ kind: "notice", id: `${secId}:empty`, label: "暂无 Stash 记录", depth: 1 });
            else
                for (const st of filteredSt) {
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
