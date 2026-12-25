/**
 * 文件树会话视图入口（tree.html）：
 * - 固定绑定 ctx.view.session + ctx.view.project；
 * - 单击文件经 ctx.open 打开到同对话预览视图；
 * - 收听同对话的 active-file / reveal-dir 广播自动展开、高亮并滚动定位（绝不抢焦点）；
 * - 按「对话 + 视图」在 ctx.data 记住展开目录与滚动位置（LRU 50）。
 */
import { createLimiter } from "../core/files-state.js";
import { foundRows } from "../core/find.js";
import { baseName, formatApiError } from "../core/format.js";
import { classifyGitStatus } from "../core/git-status.js";
import { ancestorDirs, folderChildRows, rowIndexForPath } from "../core/open-follow.js";
import { ACTIVE_FILE_QUERY_TOPIC, ACTIVE_FILE_TOPIC, parseActiveFileMessage, parseRevealDirMessage, parseTreeSessionState, REVEAL_DIR_TOPIC, TREE_VIEW_STATE_KEY, } from "../core/session-state.js";
import { readSettings } from "../core/settings.js";
import { FileTreeStore, parseGitIgnore } from "../core/tree.js";
import { connect, isNotFoundError } from "../sdk/deskmate.js";
import { createWorkspace } from "../sdk/workspace.js";
import { el, iconButton } from "./icons.js";
import { buildStateView, observeSize, PersistedBucket, SessionViewHost } from "./page-runtime.js";
import { FileTreeView } from "./tree-view.js";
const ctx = await connect();
const { workspace } = createWorkspace(ctx);
let settings = readSettings(ctx.settings.get());
let gitStatus = classifyGitStatus(null);
let ignoreRules = [];
let filterQuery = "";
let flatRows = [];
let totalUnfilteredCount = 0;
let activeFilePath = null;
let preFilterSnapshot = null;
let initialRestoredState;
/** 筛选框里有字时，后台在整个项目里按名字找到的文件；null 是没在找、或者这次没找成（退回只筛已展开的目录） */
let found = null;
let findSeq = 0;
/** 定位（展开祖先、滚过去）有几步要等后台：后发的先到时，先发的那次回来不能再改选中和滚动位置 */
let revealSeq = 0;
/** 一次最多同时拉几个目录（载入时恢复展开状态、失效后重拉） */
const DIR_FETCH_CONCURRENCY = 8;
const treeStore = new FileTreeStore();
const app = el("div", "app-shell tree-shell");
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
const treeView = new FileTreeView({
    onFilterChange: (q) => {
        if (!preFilterSnapshot) {
            preFilterSnapshot = { expanded: new Set(treeStore.expanded), scrollTop: treeView.scrollTop };
        }
        filterQuery = q;
        void runFind();
    },
    onFilterClear: () => {
        filterQuery = "";
        found = null;
        findSeq++;
        const snap = preFilterSnapshot;
        preFilterSnapshot = null;
        if (snap) {
            treeStore.expanded.clear();
            for (const d of snap.expanded)
                treeStore.expanded.add(d);
        }
        rebuildRows(false);
        if (snap)
            treeView.setScrollTop(snap.scrollTop);
    },
    onLocateActive: () => { if (activeFilePath)
        void revealPath(activeFilePath, false, false, true); },
    onCollapseAll: () => {
        treeStore.collapseAll();
        rebuildRows(false);
        persistState();
    },
    // 刷新以后树没变化的话主人看不出刷没刷：说一句
    onRefresh: () => { void host.reload(true).then(() => { if (host.mode === "ready")
        treeView.showNotice("已刷新"); }); },
    onToggleIgnored: () => toggleSetting("showIgnored"),
    onToggleHidden: () => toggleSetting("showHidden"),
    onToggleDir: (dirPath) => void toggleDirectory(dirPath),
    onOpenFile: (filePath) => {
        treeStore.selectedPath = filePath;
        treeView.setHighlightPath(filePath);
        persistState();
        void host.openInSession({ kind: "file", project: host.project, path: filePath }).then((ok) => {
            if (!ok)
                treeView.showNotice(`没能打开 ${baseName(filePath)}：预览视图没有接`);
        });
        host.pushViewNow();
    },
    onOpenDefault: (relPath) => {
        if (!host.project)
            return;
        void workspace.openDefault(host.project, relPath).then((res) => {
            // 终端脚本、应用包这类「打开就是运行」的，后台没有打开，只在访达里选中了
            if (res.revealed)
                treeView.showNotice(`${baseName(relPath)} 打开就会运行，没有直接打开，已在访达中选中`);
        }).catch((err) => {
            console.error("[workspace/tree] openDefault failed", err);
            treeView.showNotice(`没能打开 ${baseName(relPath)}`);
        });
    },
    onRevealInFinder: (relPath) => {
        if (!host.project)
            return;
        void workspace.reveal(host.project, relPath).catch((err) => {
            console.error("[workspace/tree] reveal failed", err);
            treeView.showNotice(`没能在访达中显示 ${baseName(relPath)}`);
        });
    },
    onAddToChat: (relPath) => {
        void ctx.chat?.addRef(relPath).catch((err) => {
            console.error("[workspace/tree] addRef failed", err);
            treeView.showNotice(`没能把 ${baseName(relPath)} 加到对话`);
        });
    },
    // 旧宿主（2.4.0 以前）没有 chat；不在对话的工作台里（没有 view）也不给
    addToChatAvailable: () => typeof ctx.chat?.addRef === "function" && !!ctx.view,
    // 旧宿主（2.2.0 以前）没有 inClient：宁可少给入口
    systemOpenAvailable: () => ctx.inClient?.() === true,
    onScrollChange: () => { if (!filterQuery)
        persistState(); },
});
const host = new SessionViewHost({
    ctx,
    viewId: "tree",
    overlayEl: overlayStage,
    emptyIcon: "folder",
    onModeChange: (m) => {
        const ok = m === "ready";
        treeView.rootEl.hidden = !ok;
        overlayStage.hidden = ok;
        if (m === "loading")
            renderTreeSkeleton();
    },
    loadView: async (projectId, keepSelection, token) => {
        let restoreDirs = [];
        if (!keepSelection) {
            treeStore.reset();
            filterQuery = "";
            found = null;
            findSeq++;
            preFilterSnapshot = null;
            treeView.clearFilter(false);
            restoreDirs = initialRestoredState?.expanded ?? [];
            for (const d of restoreDirs)
                treeStore.expanded.add(d);
            if (initialRestoredState?.selectedPath) {
                treeStore.selectedPath = initialRestoredState.selectedPath;
                treeView.setHighlightPath(initialRestoredState.selectedPath);
            }
        }
        else {
            restoreDirs = [...treeStore.expanded];
        }
        try {
            const rootListing = await workspace.list(projectId, "");
            if (host.isStale(token))
                return "other";
            treeStore.setListing("", rootListing);
        }
        catch (err) {
            if (host.isStale(token))
                return "other";
            host.setMode("error");
            overlayStage.replaceChildren(buildStateView({
                iconName: "alert", tone: "danger", title: "读取项目目录失败",
                desc: formatApiError(err, "请确认项目目录存在且可读。"),
                extra: [iconButton("refresh", "重试读取目录", () => void host.reload(false))],
            }));
            return "other";
        }
        // 恢复展开着的目录：限着并发拉，全部回来再画一次（以前每个目录各发一次、各重画一两遍，展开上百个目录时就是上百次全量重排）
        const limit = createLimiter(DIR_FETCH_CONCURRENCY);
        const [gitignoreRes] = await Promise.all([
            workspace.read(projectId, ".gitignore", { maxBytes: 64 * 1024 }).catch(() => null),
            ...restoreDirs.map((dir) => limit(() => fetchDir(projectId, dir, true))),
        ]);
        if (host.isStale(token))
            return "other";
        ignoreRules = gitignoreRes && !gitignoreRes.binary ? parseGitIgnore(gitignoreRes.text) : [];
        treeStore.setIgnoreRules(ignoreRules);
        rebuildRows(keepSelection);
        // 刷新时筛选框里还有字：文件可能有增删，重找一遍
        if (filterQuery.trim())
            void runFind();
        // 错峰拉取 git status（70ms），若同会话 Git 视图已广播则直接复用
        void host.requestGitStatus(70);
        if (!keepSelection && initialRestoredState?.scrollTop) {
            treeView.setScrollTop(initialRestoredState.scrollTop);
        }
        if (flatRows.length === 0 && !filterQuery) {
            // 一直空着（盯着根目录、每次变化都来看一眼）就不重画这张卡
            if (host.mode !== "empty-dir" || overlayStage.dataset.emptyKind !== emptySignature())
                renderEmptyCard();
            host.setMode("empty-dir");
            return "other";
        }
        return "ready";
    },
    // 空目录也盯着：agent 往里写了文件就自己出来（以前卡片上写着「会自动刷新」，这个状态下却根本没有在盯）
    watchInMode: (mode) => mode === "empty-dir",
    onDefaultAfterLoad: async () => {
        // 加载就绪后向同对话预览视图询问当前打开的文件，立即同步高亮
        if (host.session) {
            void ctx.broadcast(ACTIVE_FILE_QUERY_TOPIC, { session: host.session, project: host.project }).catch(() => { });
        }
    },
    // 对话里点的是文件夹（宿主换成 folder 目标）：展开它、选中、摆到顶上露出里面的东西
    acceptsTarget: (t) => t.kind === "folder",
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "folder")
            await revealPath(ev.target.path, true, true, true);
    },
    onInvalidation: (projectId, notice) => void handleInvalidation(projectId, notice),
    // 有列表的目录都盯着：里面增删改名了就重拉（文件状态的字母靠 git status，另算）
    watchInterest: () => ({ dirs: treeStore.watchedDirs(900) }),
    onGitStatus: (raw) => {
        gitStatus = classifyGitStatus(raw);
        rebuildRows(true);
    },
    readView: () => (host.mode === "ready" ? (treeStore.selectedPath ? { path: treeStore.selectedPath } : {}) : null),
});
const stateBucket = new PersistedBucket(ctx, TREE_VIEW_STATE_KEY, host.session, parseTreeSessionState);
function persistState() {
    if (!host.session || host.mode !== "ready")
        return;
    stateBucket.save({
        expanded: [...treeStore.expanded].slice(0, 160),
        scrollTop: Math.round(treeView.scrollTop),
        ...(treeStore.selectedPath ? { selectedPath: treeStore.selectedPath } : {}),
    });
}
/** 根目录是真的空，还是有东西但都被「不显示隐藏 / 忽略文件」挡住了 */
function emptyKind() {
    return (treeStore.listings.get("")?.entries ?? []).some((e) => e.name !== ".git") ? "hidden" : "empty";
}
/** 空目录卡画的是哪一种、上面有哪几个开关：变了才重画 */
const emptySignature = () => `${emptyKind()}:${settings.showHidden}:${settings.showIgnored}`;
function renderEmptyCard() {
    const kind = emptyKind();
    overlayStage.dataset.emptyKind = emptySignature();
    const refresh = iconButton("refresh", "刷新目录", () => void host.reload(false));
    if (kind === "empty") {
        overlayStage.replaceChildren(buildStateView({
            iconName: "folder", title: "这个目录里还没有文件",
            desc: "添加或生成文件后会自动刷新显示。", extra: [refresh],
        }));
        return;
    }
    // 说「还没有文件」不对：文件是有的，只是按现在的开关都不显示
    const actions = el("div", "state-actions");
    if (!settings.showHidden)
        actions.appendChild(iconButton("eye", "显示点开头的隐藏文件", () => toggleSetting("showHidden")));
    if (!settings.showIgnored)
        actions.appendChild(iconButton("eye-off", "显示被 Git 忽略的文件", () => toggleSetting("showIgnored")));
    actions.appendChild(refresh);
    overlayStage.replaceChildren(buildStateView({
        iconName: "folder", title: "这里的文件都没有显示",
        desc: "这个目录里的东西都是点开头的隐藏文件，或者被 Git 忽略了。", extra: [actions],
    }));
}
function toggleSetting(key) {
    settings = { ...settings, [key]: !settings[key] };
    void ctx.settings.set?.(key, settings[key]).catch(() => { });
    applySettings();
}
/** 开关变了：树重排；正在按名字找的重找一遍 */
function applySettings() {
    treeView.syncSettings(settings.showIgnored, settings.showHidden);
    if (filterQuery.trim()) {
        void runFind();
        return;
    }
    if (host.mode === "ready")
        rebuildRows(true);
    recheckEmpty();
}
/** 树可能从有变没、从没变有（开关变了、文件删光了）：让载入那条路重新判断该显示树还是空目录卡 */
function recheckEmpty() {
    if (host.mode === "empty-dir" || (host.mode === "ready" && flatRows.length === 0 && !filterQuery.trim()))
        void host.reload(true);
}
function renderTreeSkeleton() {
    const wrap = el("div", "skel-tree");
    for (const w of [62, 48, 74, 56, 68, 44, 70, 52]) {
        const row = el("div", "skel-tree-row");
        row.append(el("span", "skel-dot"), Object.assign(el("span", "skel-line"), { style: `width:${w}%` }));
        wrap.appendChild(row);
    }
    overlayStage.replaceChildren(wrap);
}
const flattenOpts = () => ({
    fileDecorations: gitStatus.fileDecorations,
    dirtyDirs: gitStatus.dirtyDirs,
    dirtyDirCounts: gitStatus.dirtyDirCounts,
    ignoredPaths: gitStatus.ignoredPaths,
    ignoreRules,
    showIgnored: settings.showIgnored,
    showHidden: settings.showHidden,
    filter: filterQuery,
});
function rebuildRows(preserveScroll) {
    const opts = flattenOpts();
    const filtering = filterQuery.trim().length > 0;
    if (filtering && found) {
        flatRows = foundRows(found, filterQuery, gitStatus.fileDecorations);
    }
    else {
        flatRows = treeStore.flatten(opts);
        if (!filtering)
            totalUnfilteredCount = flatRows.filter((r) => r.kind !== "notice").length;
        // 这次没找成（后台出错）：下面只是已展开的目录里的，照实说，别让人以为搜遍了
        else
            flatRows.push({ path: "__find_local__", name: "没能在整个项目里找，下面只是已展开的目录里的", kind: "notice", depth: 0, expanded: false, loading: false, ignored: false });
    }
    treeView.renderRows(flatRows, {
        totalVisible: totalUnfilteredCount,
        totalChanges: gitStatus.totalChanges,
        filtering,
        preserveScroll,
        ...(filtering && found ? { foundTotal: found.total } : {}),
    });
}
/** 筛选框里有字：让后台按名字在整个项目里找（照「显示隐藏 / 忽略文件」的开关），回来再画 */
async function runFind() {
    const query = filterQuery.trim();
    if (!host.project || !query)
        return;
    const seq = ++findSeq;
    let result = null;
    try {
        result = await workspace.find(host.project, query, { includeIgnored: settings.showIgnored, includeHidden: settings.showHidden });
    }
    catch (err) {
        console.warn("[workspace/tree] find failed", err);
    }
    // 等的这一会儿主人又打了字、清空了：这份结果不要了
    if (seq !== findSeq || filterQuery.trim() !== query)
        return;
    found = result;
    rebuildRows(false);
}
/** silent：只改数据不重画（一批目录一起拉时由调用方最后画一次） */
async function fetchDir(projectId, dir, silent = false) {
    const had = treeStore.hasListing(dir);
    const loadToken = host.loadToken;
    if (!had) {
        treeStore.setLoading(dir, true);
        if (!silent)
            rebuildRows(true);
    }
    try {
        const listing = await workspace.list(projectId, dir);
        // 等的这一会儿整棵树重新载入过（换了一轮）：这份列表是上一轮的，不往里放
        if (loadToken !== host.loadToken)
            return false;
        treeStore.setListing(dir, listing);
        if (!silent)
            rebuildRows(true);
        return true;
    }
    catch (err) {
        if (loadToken !== host.loadToken)
            return false;
        if (!had)
            treeStore.setLoading(dir, false);
        if (dir && isNotFoundError(err)) {
            treeStore.expanded.delete(dir);
            treeStore.listings.delete(dir);
        }
        else if (!had)
            treeStore.setDirError(dir, formatApiError(err, "目录读取失败"));
        if (!silent)
            rebuildRows(true);
        return false;
    }
}
async function toggleDirectory(dir) {
    if (!host.project)
        return;
    const { rows, needsLoad } = treeStore.toggleDirInRows(flatRows, dir, flattenOpts());
    flatRows = rows;
    if (!filterQuery.trim())
        totalUnfilteredCount = flatRows.filter((r) => r.kind !== "notice").length;
    treeView.renderRows(flatRows, {
        totalVisible: totalUnfilteredCount,
        totalChanges: gitStatus.totalChanges,
        filtering: filterQuery.trim().length > 0,
        preserveScroll: true,
    });
    persistState();
    if (needsLoad)
        await fetchDir(host.project, dir);
}
/**
 * 展开祖先目录并滚动到目标路径（不抢焦点）。
 * announce：主人自己点的定位（不是跟着预览自动走的），目标按现在的开关不显示时说一句，不然点了毫无反应。
 */
async function revealPath(relPath, flash, isDir = false, announce = false) {
    if (!host.project || host.mode !== "ready" || !relPath)
        return;
    // 中间要等后台拉目录：连着来两次定位（agent 连开 A、B），先发的 A 后到时不能把选中和滚动位置盖回 A
    const seq = ++revealSeq;
    const stale = () => seq !== revealSeq || host.mode !== "ready";
    const dirsToOpen = isDir ? ancestorDirs(`${relPath}/_`) : ancestorDirs(relPath);
    for (const dir of dirsToOpen) {
        if (stale())
            return;
        if (dir)
            treeStore.expanded.add(dir);
        if (!treeStore.hasListing(dir)) {
            const ok = await fetchDir(host.project, dir);
            if (!ok) {
                if (dir)
                    treeStore.expanded.delete(dir);
                break;
            }
        }
    }
    if (stale())
        return;
    treeStore.selectedPath = relPath;
    rebuildRows(true);
    treeView.setHighlightPath(relPath);
    let idx = rowIndexForPath(flatRows, relPath);
    let rowPath = relPath;
    // 落在合成的那一行（deep/a → deep/a/b/c）：选中、高亮跟着那一行走；打开的是文件夹就把那一行也摊开。
    // 摊开一层，合成就往下长一层（行尾的路径跟着变），所以一直找到不再变为止（单孩子链最多走 16 层）
    for (let round = 0; round < 16 && idx >= 0; round++) {
        const at = flatRows[idx]?.path ?? relPath;
        if (at === rowPath && round > 0)
            break;
        rowPath = at;
        if (rowPath === relPath)
            break;
        treeStore.selectedPath = rowPath;
        if (isDir && !treeStore.expanded.has(rowPath)) {
            treeStore.expanded.add(rowPath);
            if (!treeStore.hasListing(rowPath))
                await fetchDir(host.project, rowPath);
            if (stale())
                return;
        }
        rebuildRows(true);
        treeView.setHighlightPath(rowPath);
        idx = rowIndexForPath(flatRows, relPath);
    }
    if (idx >= 0 && isDir)
        treeView.revealFolder(idx, folderChildRows(flatRows, idx));
    else if (idx >= 0)
        treeView.scrollToIndex(idx);
    // 树里没有这一行：正在按名字找文件、被「不显示隐藏 / 忽略文件」挡住了，或者文件已经不在了
    else if (announce)
        treeView.showNotice(filterQuery.trim() ? "正在找文件，清空筛选框再定位" : `${baseName(relPath)} 现在不在树里：可能被「显示隐藏 / 忽略文件」的开关挡住了，或者已经不在了`);
    if (flash && idx >= 0)
        treeView.flashPath(rowPath);
    persistState();
}
async function handleInvalidation(projectId, notice) {
    if (projectId !== host.project)
        return;
    // 空目录：根目录里一有动静就重新看一眼（有文件了就出树，还是空的就不动）
    if (host.mode === "empty-dir") {
        if (notice.resyncRequired || notice.invalidatedDirs.includes(""))
            void host.reload(true);
        return;
    }
    if (host.mode !== "ready")
        return;
    const plan = treeStore.planInvalidation(notice, null);
    const tasks = [];
    if (plan.reloadGit)
        tasks.push(host.requestGitStatus(80));
    // 限着并发拉、不逐个重画，全部回来画一次（面板每次从隐藏变可见都会来一遍「全部重拉」）
    const limit = createLimiter(DIR_FETCH_CONCURRENCY);
    for (const dir of plan.reloadDirs)
        tasks.push(limit(() => fetchDir(projectId, dir, true)));
    await Promise.all(tasks);
    if (host.mode !== "ready")
        return;
    if (plan.reloadDirs.length > 0) {
        // 正在按名字找文件：文件有增删，重找一遍
        if (filterQuery.trim() && found)
            void runFind();
        else {
            rebuildRows(true);
            recheckEmpty();
        }
    }
}
const offActiveFile = ctx.onMessage(ACTIVE_FILE_TOPIC, (raw) => {
    if (!host.session)
        return;
    const msg = parseActiveFileMessage(raw, host.session);
    if (!msg || msg.project !== host.project)
        return;
    activeFilePath = msg.path;
    treeView.setActiveFile(msg.path);
    if (msg.path && host.mode === "ready") {
        void revealPath(msg.path, msg.source === "follow", false);
    }
});
const offRevealDir = ctx.onMessage(REVEAL_DIR_TOPIC, (raw) => {
    if (!host.session)
        return;
    const msg = parseRevealDirMessage(raw, host.session);
    if (!msg || msg.project !== host.project || host.mode !== "ready")
        return;
    if (!msg.path) {
        treeView.setScrollTop(0);
        return;
    }
    void revealPath(msg.path, true, true, true);
});
const stopSize = observeSize(app, ctx, ({ width, height }) => {
    app.classList.toggle("is-wide-short", width >= 600 && height < 260);
    app.classList.toggle("is-compact-h", height < 190);
});
const offSettings = ctx.settings.onChange((values) => {
    const next = readSettings(values);
    const changed = next.showIgnored !== settings.showIgnored || next.showHidden !== settings.showHidden;
    settings = next;
    if (changed)
        applySettings();
});
window.addEventListener("pagehide", (event) => {
    if (event.persisted)
        return;
    offActiveFile();
    offRevealDir();
    offSettings();
    stopSize();
    stateBucket.dispose();
    treeView.dispose();
    host.dispose();
});
app.append(treeView.rootEl, overlayStage);
document.body.replaceChildren(app);
treeView.syncSettings(settings.showIgnored, settings.showHidden);
globalThis.__WORKSPACE_METRICS__ = () => ({
    view: "tree",
    treeTotalRows: flatRows.length,
    treeMountedRows: treeView.mountedRowCount(),
});
await host.start(async () => {
    initialRestoredState = await stateBucket.load();
});
