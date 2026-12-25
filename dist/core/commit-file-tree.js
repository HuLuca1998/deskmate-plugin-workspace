import { baseName, normalizeRelPath } from "./format.js";
import { buildPathTrie, compactTrieChain } from "./tree.js";
function cmpStr(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
function collectDirIds(parent, depth, allDirIds, topDirIds) {
    for (const child of parent.children.values()) {
        const compacted = compactTrieChain(child);
        for (const id of compacted.compactIds) {
            allDirIds.push(id);
            if (depth === 0)
                topDirIds.push(id);
        }
        collectDirIds(compacted.node, depth + 1, allDirIds, topDirIds);
    }
}
/** 收集文件列表构建出的全部目录 ID 与首层目录 ID。 */
export function collectCommitFileDirIds(files) {
    const trie = buildPathTrie("cf", files, (f) => normalizeRelPath(f.path).split("/").filter(Boolean));
    const allDirIds = [];
    const topDirIds = [];
    collectDirIds(trie, 0, allDirIds, topDirIds);
    return { allDirIds, topDirIds };
}
/** 默认展开策略：文件数 <= 30 全部展开一眼看完；大提交仅展开首层目录避免淹没。 */
export function defaultExpandedCommitDirs(files) {
    const { allDirIds, topDirIds } = collectCommitFileDirIds(files);
    return new Set(files.length <= 30 ? allDirIds : topDirIds);
}
/** 切换一个目录行（单孩子压缩链一次全部展开或折叠）。 */
export function toggleCommitDirNode(expanded, row) {
    const ids = row.compactIds.length > 0 ? row.compactIds : [row.id];
    const isOpen = ids.every((id) => expanded.has(id));
    if (isOpen) {
        for (const id of ids)
            expanded.delete(id);
        return false;
    }
    for (const id of ids)
        expanded.add(id);
    return true;
}
/** 将提交变更文件按目录扁平化为虚拟树行。 */
export function flattenCommitFileTree(files, expanded) {
    const trie = buildPathTrie("cf", files, (f) => normalizeRelPath(f.path).split("/").filter(Boolean));
    const allDirIds = [];
    const topDirIds = [];
    const rows = [];
    const emit = (parent, depth, visible) => {
        const dirs = [...parent.children.values()].sort((a, b) => cmpStr(a.name, b.name));
        for (const dir of dirs) {
            const compacted = compactTrieChain(dir);
            const end = compacted.node;
            for (const id of compacted.compactIds) {
                allDirIds.push(id);
                if (depth === 0)
                    topDirIds.push(id);
            }
            const isOpen = compacted.compactIds.every((id) => expanded.has(id));
            if (visible) {
                rows.push({
                    kind: "dir",
                    id: end.id,
                    label: compacted.label,
                    fullPath: end.id.slice(3), // 去掉 "cf:"
                    fileCount: end.leafCount,
                    depth,
                    expanded: isOpen,
                    compactIds: compacted.compactIds,
                });
            }
            emit(end, depth + 1, visible && isOpen);
        }
        if (!visible)
            return;
        const leaves = [...parent.leaves].sort((a, b) => cmpStr(baseName(a.path), baseName(b.path)));
        for (const file of leaves) {
            const name = baseName(file.path) || file.path;
            const origName = file.origPath ? baseName(file.origPath) : undefined;
            rows.push({
                kind: "file",
                id: `cf:file:${file.path}`,
                name,
                ...(origName ? { origName } : {}),
                depth,
                file,
            });
        }
    };
    emit(trie, 0, true);
    return { rows, allDirIds, topDirIds };
}
/**
 * 右上的变更文件树收到一次「重画」该怎么办。Git 视图任何一次刷新（别的视图广播了 git status、加载了更多提交、
 * agent 改了任意一个文件）都会把整个右栏重画一遍；以前每次都回到第一行，主人在一个改了两百个文件的提交里
 * 滚到一半就被打回去。
 * - keep：还是同一次提交、同一份文件列表、列表也画着：什么都不用动；
 * - keep-scroll：同一次提交但列表换了一份（重新读过）：重排，滚到哪儿还在哪儿；
 * - reset：换了一次提交：从头看。
 */
export function planFilesRender(prev, next) {
    if (prev.owner !== next.owner)
        return "reset";
    return prev.hasList && prev.files === next.files ? "keep" : "keep-scroll";
}
