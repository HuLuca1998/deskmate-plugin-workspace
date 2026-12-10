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
