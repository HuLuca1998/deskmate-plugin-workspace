/**
 * 文件树会话视图入口（tree.html）：
 * - 固定绑定 ctx.view.session + ctx.view.project；
 * - 单击文件经 ctx.open 打开到同对话预览视图；
 * - 收听同对话的 active-file / reveal-dir 广播自动展开、高亮并滚动定位（绝不抢焦点）；
 * - 按「对话 + 视图」在 ctx.data 记住展开目录与滚动位置（LRU 50）。
 */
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
        rebuildRows(false);
    },
    onFilterClear: () => {
        filterQuery = "";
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
        void revealPath(activeFilePath, false); },
    onCollapseAll: () => {
        treeStore.collapseAll();
        rebuildRows(false);
        persistState();
    },
    onRefresh: () => { void host.reload(true); },
    onToggleIgnored: () => {
        settings = { ...settings, showIgnored: !settings.showIgnored };
        void ctx.settings.set?.("showIgnored", settings.showIgnored).catch(() => { });
        treeView.syncSettings(settings.showIgnored, settings.showHidden);
        rebuildRows(true);
    },
    onToggleHidden: () => {
        settings = { ...settings, showHidden: !settings.showHidden };
        void ctx.settings.set?.("showHidden", settings.showHidden).catch(() => { });
        treeView.syncSettings(settings.showIgnored, settings.showHidden);
        rebuildRows(true);
    },
    onToggleDir: (dirPath) => void toggleDirectory(dirPath),
    onOpenFile: (filePath) => {
        treeStore.selectedPath = filePath;
        treeView.setHighlightPath(filePath);
        persistState();
        host.openInSession({ kind: "file", project: host.project, path: filePath });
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
        const [gitignoreRes] = await Promise.all([
            workspace.read(projectId, ".gitignore", { maxBytes: 64 * 1024 }).catch(() => null),
            ...restoreDirs.map((dir) => fetchDir(projectId, dir)),
        ]);
        if (host.isStale(token))
            return "other";
        ignoreRules = gitignoreRes && !gitignoreRes.binary ? parseGitIgnore(gitignoreRes.text) : [];
        treeStore.setIgnoreRules(ignoreRules);
        rebuildRows(keepSelection);
        // 错峰拉取 git status（70ms），若同会话 Git 视图已广播则直接复用
        void host.requestGitStatus(70);
        if (!keepSelection && initialRestoredState?.scrollTop) {
            treeView.setScrollTop(initialRestoredState.scrollTop);
        }
        if (flatRows.length === 0 && !filterQuery) {
            overlayStage.replaceChildren(buildStateView({
                iconName: "folder", title: "这个目录里还没有文件",
                desc: "添加或生成文件后会自动刷新显示。",
                extra: [iconButton("refresh", "刷新目录", () => void host.reload(false))],
            }));
            host.setMode("empty-dir");
            return "other";
        }
        return "ready";
    },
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
            await revealPath(ev.target.path, true, true);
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
    if (!filterQuery.trim()) {
        flatRows = treeStore.flatten(opts);
        totalUnfilteredCount = flatRows.filter((r) => r.kind !== "notice").length;
    }
    else {
        flatRows = treeStore.flatten(opts);
    }
    treeView.renderRows(flatRows, {
        totalVisible: totalUnfilteredCount,
        totalChanges: gitStatus.totalChanges,
        filtering: filterQuery.trim().length > 0,
        preserveScroll,
    });
}
async function fetchDir(projectId, dir) {
    const had = treeStore.hasListing(dir);
    if (!had) {
        treeStore.setLoading(dir, true);
        rebuildRows(true);
    }
    try {
        const listing = await workspace.list(projectId, dir);
        if (projectId !== host.project)
            return false;
        treeStore.setListing(dir, listing);
        rebuildRows(true);
        return true;
    }
    catch (err) {
        if (!had)
            treeStore.setLoading(dir, false);
        if (dir && isNotFoundError(err)) {
            treeStore.expanded.delete(dir);
            treeStore.listings.delete(dir);
        }
        else if (!had)
            treeStore.setDirError(dir, formatApiError(err, "目录读取失败"));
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
/** 展开祖先目录并滚动到目标路径（不抢焦点）。 */
async function revealPath(relPath, flash, isDir = false) {
    if (!host.project || host.mode !== "ready" || !relPath)
        return;
    const dirsToOpen = isDir ? ancestorDirs(`${relPath}/_`) : ancestorDirs(relPath);
    for (const dir of dirsToOpen) {
        if (host.mode !== "ready")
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
    if (host.mode !== "ready")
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
            if (host.mode !== "ready")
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
    if (flash)
        treeView.flashPath(rowPath);
    persistState();
}
async function handleInvalidation(projectId, notice) {
    if (projectId !== host.project || host.mode !== "ready")
        return;
    const plan = treeStore.planInvalidation(notice, null);
    const tasks = [];
    if (plan.reloadGit)
        tasks.push(host.requestGitStatus(80));
    for (const dir of plan.reloadDirs)
        tasks.push(fetchDir(projectId, dir));
    await Promise.all(tasks);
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
    void revealPath(msg.path, true, true);
});
const stopSize = observeSize(app, ctx, ({ width, height }) => {
    app.classList.toggle("is-wide-short", width >= 600 && height < 260);
    app.classList.toggle("is-compact-h", height < 190);
});
ctx.settings.onChange((values) => {
    settings = readSettings(values);
    treeView.syncSettings(settings.showIgnored, settings.showHidden);
    rebuildRows(true);
});
window.addEventListener("pagehide", (event) => {
    if (event.persisted)
        return;
    offActiveFile();
    offRevealDir();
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
