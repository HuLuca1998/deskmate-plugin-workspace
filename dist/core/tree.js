import { normalizeRelPath, parentDir } from "./format.js";
/** 将 .gitignore 文本编译为轻量匹配规则（支持注释、!取反、目录尾斜杠、*、?、**）。 */
export function parseGitIgnore(text) {
    const rules = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#"))
            continue;
        let pattern = trimmed;
        let negated = false;
        if (pattern.startsWith("!")) {
            negated = true;
            pattern = pattern.slice(1);
        }
        else if (pattern.startsWith("\\#") || pattern.startsWith("\\!")) {
            pattern = pattern.slice(1);
        }
        const dirOnly = pattern.endsWith("/");
        if (dirOnly)
            pattern = pattern.slice(0, -1);
        if (!pattern)
            continue;
        const anchored = pattern.includes("/");
        if (pattern.startsWith("/"))
            pattern = pattern.slice(1);
        const regexStr = globToRegex(pattern);
        const full = anchored ? `^${regexStr}$` : `(?:^|/)${regexStr}$`;
        rules.push({ negated, dirOnly, anchored, regex: new RegExp(full) });
    }
    return rules;
}
function globToRegex(glob) {
    let out = "";
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i] ?? "";
        if (ch === "*") {
            if (glob[i + 1] === "*") {
                if (glob[i + 2] === "/") {
                    out += "(?:.*/)?";
                    i += 2;
                }
                else {
                    out += ".*";
                    i += 1;
                }
            }
            else {
                out += "[^/]*";
            }
        }
        else if (ch === "?") {
            out += "[^/]";
        }
        else if (".+^${}()|[]\\".includes(ch)) {
            out += `\\${ch}`;
        }
        else {
            out += ch;
        }
    }
    return out;
}
/** 判断相对路径是否被 .gitignore 规则集忽略。 */
export function isPathIgnoredByRules(relPath, isDir, rules) {
    const clean = normalizeRelPath(relPath);
    if (!clean)
        return false;
    let ignored = false;
    for (const rule of rules) {
        if (rule.dirOnly && !isDir)
            continue;
        if (rule.regex.test(clean)) {
            ignored = !rule.negated;
        }
    }
    return ignored;
}
/** 计算固定行高虚拟列表的可见切片，保证同屏 DOM 行数严格受控。 */
export function computeVirtualWindow(totalCount, scrollTop, viewportHeight, rowHeight, overscan = 4) {
    if (totalCount <= 0 || rowHeight <= 0) {
        return { start: 0, end: 0, totalHeight: 0, offsetY: 0 };
    }
    const safeTop = Math.max(0, scrollTop);
    const safeViewport = Math.max(rowHeight, viewportHeight);
    const visibleCount = Math.ceil(safeViewport / rowHeight);
    const rawStart = Math.floor(safeTop / rowHeight);
    const start = Math.max(0, Math.min(totalCount, rawStart - overscan));
    const end = Math.min(totalCount, rawStart + visibleCount + overscan);
    return {
        start,
        end,
        totalHeight: totalCount * rowHeight,
        offsetY: start * rowHeight,
    };
}
/**
 * 纯逻辑文件树状态：懒加载目录缓存、展开折叠、监听失效规划、扁平化可见行。
 */
export class FileTreeStore {
    expanded = new Set();
    listings = new Map();
    loading = new Set();
    dirErrors = new Map();
    selectedPath = null;
    ignoreRules = [];
    ruleIgnored = new Map();
    reset() {
        this.expanded.clear();
        this.listings.clear();
        this.loading.clear();
        this.dirErrors.clear();
        this.ruleIgnored.clear();
        this.selectedPath = null;
    }
    /** 更新 .gitignore 规则集并仅重算一次各已缓存目录的忽略集合。 */
    setIgnoreRules(rules) {
        this.ignoreRules = rules;
        this.ruleIgnored.clear();
        if (rules.length === 0)
            return;
        for (const [dir, listing] of this.listings) {
            this.cacheDirIgnored(dir, listing);
        }
    }
    hasListing(dir) {
        return this.listings.has(normalizeRelPath(dir));
    }
    setLoading(dir, active) {
        const key = normalizeRelPath(dir);
        if (active)
            this.loading.add(key);
        else
            this.loading.delete(key);
    }
    setListing(dir, listing) {
        const key = normalizeRelPath(dir);
        this.listings.set(key, listing);
        this.loading.delete(key);
        this.dirErrors.delete(key);
        this.cacheDirIgnored(key, listing);
    }
    setDirError(dir, message) {
        const key = normalizeRelPath(dir);
        this.loading.delete(key);
        this.dirErrors.set(key, message);
    }
    cacheDirIgnored(dir, listing) {
        if (this.ignoreRules.length === 0) {
            this.ruleIgnored.delete(dir);
            return;
        }
        const set = new Set();
        for (const entry of listing.entries) {
            if (entry.name === ".git")
                continue;
            const fullPath = dir ? `${dir}/${entry.name}` : entry.name;
            if (isPathIgnoredByRules(fullPath, entry.kind === "dir", this.ignoreRules)) {
                set.add(entry.name);
            }
        }
        this.ruleIgnored.set(dir, set);
    }
    /**
     * 切换目录展开/折叠；只在首次展开且未缓存时要求调 workspace.list。
     */
    toggleDir(dir) {
        const key = normalizeRelPath(dir);
        if (!key)
            return { expanded: true, needsLoad: !this.listings.has("") };
        if (this.expanded.has(key)) {
            this.expanded.delete(key);
            return { expanded: false, needsLoad: false };
        }
        this.expanded.add(key);
        return { expanded: true, needsLoad: !this.listings.has(key) };
    }
    /**
     * 局部增删行数组完成展开/折叠（避免每次全量扁平化，同时保持未变行对象引用不变供虚拟列表复用节点）。
     */
    toggleDirInRows(rows, dir, opts) {
        const key = normalizeRelPath(dir);
        const { expanded, needsLoad } = this.toggleDir(key);
        const query = opts.filter?.trim() ?? "";
        if (query)
            return { rows: this.flatten(opts), expanded, needsLoad };
        const idx = rows.findIndex((r) => r.path === key && r.kind === "dir");
        if (idx < 0)
            return { rows: this.flatten(opts), expanded, needsLoad };
        const cur = rows[idx];
        if (!expanded) {
            let end = idx + 1;
            while (end < rows.length && rows[end].depth > cur.depth)
                end++;
            const dirtyDot = opts.dirtyDirs?.get(key);
            const nextRow = {
                ...cur,
                expanded: false,
                loading: false,
                ...(dirtyDot ? { dirtyDot } : { dirtyDot: undefined }),
            };
            if (!dirtyDot)
                delete nextRow.dirtyDot;
            const next = rows.slice(0, idx);
            next.push(nextRow);
            for (let i = end; i < rows.length; i++)
                next.push(rows[i]);
            return { rows: next, expanded, needsLoad };
        }
        const nextRow = { ...cur, expanded: true, loading: needsLoad };
        delete nextRow.dirtyDot;
        const inserted = needsLoad ? [] : this.flattenSubtree(key, cur.depth + 1, opts);
        const next = rows.slice(0, idx);
        next.push(nextRow, ...inserted);
        for (let i = idx + 1; i < rows.length; i++)
            next.push(rows[i]);
        return { rows: next, expanded, needsLoad };
    }
    /** 展开某个路径的所有祖先目录，返回尚未缓存、需要拉取的目录列表（从浅到深）。 */
    expandAncestors(relPath) {
        const clean = normalizeRelPath(relPath);
        if (!clean)
            return this.listings.has("") ? [] : [""];
        const parts = clean.split("/");
        const missing = [];
        if (!this.listings.has(""))
            missing.push("");
        let acc = "";
        for (let i = 0; i < parts.length - 1; i++) {
            acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
            this.expanded.add(acc);
            if (!this.listings.has(acc))
                missing.push(acc);
        }
        return missing;
    }
    collapseAll() {
        this.expanded.clear();
    }
    /** 判断目录当前是否展开（根目录 "" 始终视作展开）。 */
    isDirActive(dir) {
        const key = normalizeRelPath(dir);
        return key === "" || this.expanded.has(key);
    }
    /**
     * 收到宿主失效通知时，规划最小重取集：
     * - resyncRequired：清空目录缓存并返回全部已展开目录 + 当前文件 + git；
     * - 局部失效：只重取受影响的已展开目录与当前打开文件，未展开目录直接丢缓存即可（下次点开再取）。
     */
    planInvalidation(notice, openFilePath) {
        const openClean = openFilePath ? normalizeRelPath(openFilePath) : null;
        const reloadGit = Boolean(notice.resyncRequired || notice.git?.worktree || notice.git?.shared);
        if (notice.resyncRequired) {
            // 保留已展开目录的现有缓存，取回新数据再替换，避免树闪成 0 项与滚动归零；未展开目录直接清缓存即可
            for (const dir of [...this.listings.keys()]) {
                if (dir !== "" && !this.expanded.has(dir)) {
                    this.listings.delete(dir);
                    this.ruleIgnored.delete(dir);
                }
            }
            const dirs = ["", ...[...this.expanded].sort()];
            return {
                reloadDirs: dirs,
                reloadOpenFile: Boolean(openClean),
                reloadGit: true,
            };
        }
        const touchedDirs = new Set();
        for (const rawDir of notice.invalidatedDirs) {
            touchedDirs.add(normalizeRelPath(rawDir));
        }
        const touchedFiles = new Set();
        for (const rawFile of notice.invalidatedFiles) {
            const f = normalizeRelPath(rawFile);
            if (!f)
                continue;
            touchedFiles.add(f);
            touchedDirs.add(parentDir(f));
        }
        const reloadDirs = [];
        for (const dir of touchedDirs) {
            if (this.isDirActive(dir)) {
                reloadDirs.push(dir);
            }
            else {
                // 未展开的目录如果之前缓存过，清掉缓存，下次点开时自然重取最新列表
                this.listings.delete(dir);
            }
        }
        reloadDirs.sort();
        let reloadOpenFile = false;
        if (openClean) {
            if (touchedFiles.has(openClean)) {
                reloadOpenFile = true;
            }
            else if (notice.dirsOnly) {
                const openParent = parentDir(openClean);
                if (touchedDirs.has(openParent))
                    reloadOpenFile = true;
            }
        }
        return { reloadDirs, reloadOpenFile, reloadGit };
    }
    /** 仅扁平化某个目录的子树（不重跑整棵树），供局部展开插行复用。 */
    flattenSubtree(dir, startDepth, opts) {
        if (opts.ignoreRules && opts.ignoreRules !== this.ignoreRules) {
            this.setIgnoreRules(opts.ignoreRules);
        }
        const query = opts.filter?.trim().toLowerCase() ?? "";
        const rows = [];
        const visit = (curDir, depth) => {
            const listing = this.listings.get(curDir);
            if (!listing) {
                const dirErr = this.dirErrors.get(curDir);
                if (dirErr && !query) {
                    rows.push({
                        path: `${curDir ? `${curDir}/` : ""}__error__`,
                        name: `读取失败：${dirErr}`,
                        kind: "notice",
                        depth,
                        expanded: false,
                        loading: false,
                        ignored: false,
                    });
                }
                return;
            }
            const dirIgnored = this.ruleIgnored.get(curDir);
            for (const entry of listing.entries) {
                if (entry.name === ".git")
                    continue;
                const fullPath = curDir ? `${curDir}/${entry.name}` : entry.name;
                const isDir = entry.kind === "dir";
                const deco = opts.fileDecorations?.get(fullPath);
                const ignored = Boolean(deco?.ignored) ||
                    Boolean(opts.ignoredPaths?.has(fullPath)) ||
                    Boolean(dirIgnored?.has(entry.name));
                if (!opts.showIgnored && ignored)
                    continue;
                if (!opts.showHidden && entry.name.startsWith(".") && !deco)
                    continue;
                const isExpanded = isDir && this.expanded.has(fullPath);
                const isLoading = isDir && this.loading.has(fullPath);
                const dirtyDot = isDir && !isExpanded ? opts.dirtyDirs?.get(fullPath) : undefined;
                const row = {
                    path: fullPath,
                    name: entry.name,
                    kind: entry.kind,
                    depth,
                    expanded: isExpanded,
                    loading: isLoading,
                    ...(entry.size !== undefined ? { size: entry.size } : {}),
                    ...(deco ? { gitBadge: deco.badge, gitTone: deco.tone } : {}),
                    ...(dirtyDot ? { dirtyDot } : {}),
                    ignored,
                };
                if (!query) {
                    rows.push(row);
                    if (isExpanded)
                        visit(fullPath, depth + 1);
                }
                else {
                    const selfMatch = entry.name.toLowerCase().includes(query) ||
                        fullPath.toLowerCase().includes(query);
                    const before = rows.length;
                    rows.push(row);
                    if (isExpanded)
                        visit(fullPath, depth + 1);
                    if (!selfMatch && rows.length === before + 1)
                        rows.pop();
                }
            }
            if (listing.truncated && !query) {
                rows.push({
                    path: `${curDir ? `${curDir}/` : ""}__truncated__`,
                    name: "目录条目过多，已按上限截断展示",
                    kind: "notice",
                    depth,
                    expanded: false,
                    loading: false,
                    ignored: false,
                });
            }
        };
        visit(normalizeRelPath(dir), startDepth);
        return rows;
    }
    /** 将已加载且展开的树扁平化为虚拟列表行数组。 */
    flatten(opts) {
        return this.flattenSubtree("", 0, opts);
    }
}
