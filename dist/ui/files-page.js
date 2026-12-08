import { mergeProjectUiState, pickInitialFile, PROJECT_UI_STATE_KEY, readProjectUiState } from "../core/files-state.js";
import { formatApiError, normalizeRelPath } from "../core/format.js";
import { classifyGitStatus, GIT_STATUS_TOPIC, parseGitStatusMessage } from "../core/git-status.js";
import { isMarkdownFile } from "../core/markdown.js";
import { ancestorDirs, FOLLOW_ENABLED_KEY, followVisualMode, nearestExistingDir, pauseFollowOnInteraction, pickGitDiffForPath, readFollowEnabled, shouldAcceptOpen, toggleFollowState, } from "../core/open-follow.js";
import { readSettings } from "../core/settings.js";
import { FileTreeStore, parseGitIgnore } from "../core/tree.js";
import { connect, isNotFoundError, isNotGrantedError } from "../sdk/deskmate.js";
import { BreadcrumbController } from "./files-crumbs.js";
import { FilesPreviewView, loadPreview } from "./files-preview.js";
import { FilesTreePane } from "./files-tree-pane.js";
import { el, icon, iconButton } from "./icons.js";
import { bindWidthBreakpoint, currentSelectionText, WorkspacePageHost } from "./page-runtime.js";
import { buildStateView } from "./project-bar.js";
const NARROW_BREAKPOINT = 640;
const ctx = await connect();
let settings = readSettings(ctx.settings.get());
let gitStatus = classifyGitStatus(null);
let ignoreRules = [];
let filterQuery = "", treeOpenWide = true, drawerOpen = false, isNarrow = window.innerWidth < NARROW_BREAKPOINT;
let currentLoaded = null, currentFilePath = null;
let fileViewTab = "content", mdMode = "rendered";
let followState = { enabled: true, paused: false };
let flatRows = [];
let previewToken = 0, previewAbort = null;
let lastSharedStatusProject = "", lastSharedStatusAt = 0;
let savedLastFile = null, uiStateRaw = null;
let saveUiTimer = null;
const treeStore = new FileTreeStore();
const app = el("div", "app-shell");
const topbar = el("header", "topbar"), topActions = el("div", "topbar-actions");
const stage = el("main", "files-stage"), overlayStage = el("div", "overlay-stage"), topbarSep = el("span", "topbar-sep");
overlayStage.hidden = true;
function persistUiState(projectId) {
    if (!projectId)
        return;
    if (saveUiTimer !== null)
        clearTimeout(saveUiTimer);
    saveUiTimer = setTimeout(() => {
        saveUiTimer = null;
        const patch = {
            treeWidth: treePane.getTreeWidth(), treeOpen: treeOpenWide,
            expanded: [...treeStore.expanded].slice(0, 120),
            ...(currentFilePath ? { lastFile: currentFilePath } : {}),
        };
        uiStateRaw = mergeProjectUiState(uiStateRaw, projectId, patch);
        void ctx.data.write(PROJECT_UI_STATE_KEY, uiStateRaw).catch(() => { });
    }, 280);
}
const makeSeg = (label, ...btns) => {
    const g = el("div", "md-seg");
    g.setAttribute("role", "group");
    g.setAttribute("aria-label", label);
    g.hidden = true;
    g.append(...btns);
    return g;
};
const contentTabBtn = iconButton("file-code", "查看文件内容", () => setFileViewTab("content"), "md-seg-btn");
const diffTabBtn = iconButton("git-diff", "查看此文件的 Git 改动", () => setFileViewTab("diff"), "md-seg-btn");
const fileViewSeg = makeSeg("文件视图切换", contentTabBtn, diffTabBtn);
fileViewSeg.classList.add("file-view-seg");
const mdRenderBtn = iconButton("book-open", "Markdown 渲染预览", () => setMdMode("rendered"), "md-seg-btn");
const mdSourceBtn = iconButton("code", "查看 Markdown 源码", () => setMdMode("source"), "md-seg-btn");
const mdSeg = makeSeg("Markdown 视图模式", mdRenderBtn, mdSourceBtn);
const followBtn = iconButton("follow", "跟随副手打开的文件", () => {
    const { next, persistEnabled } = toggleFollowState(followState);
    followState = next;
    if (persistEnabled !== null)
        void ctx.data.write(FOLLOW_ENABLED_KEY, persistEnabled).catch(() => { });
    syncFollowButton();
});
const wrapBtn = iconButton("wrap", "切换代码自动换行", () => {
    settings = { ...settings, wordWrap: !settings.wordWrap };
    void ctx.settings.set?.("wordWrap", settings.wordWrap).catch(() => { });
    syncToolButtons();
    renderCurrentPreview(true, false);
});
const refreshBtn = iconButton("refresh", "刷新当前项目与文件", () => { if (host.currentProject)
    void host.reloadProject(true); });
const toggleTreeBtn = iconButton("sidebar-right", "展开或收起右侧文件树", () => {
    if (isNarrow)
        drawerOpen = !drawerOpen;
    else {
        treeOpenWide = !treeOpenWide;
        persistUiState(host.currentProject);
    }
    syncLayout();
});
const onUserInteract = () => {
    const next = pauseFollowOnInteraction(followState);
    if (next !== followState) {
        followState = next;
        syncFollowButton();
    }
};
const host = new WorkspacePageHost({
    ctx, overlayEl: overlayStage, emptyIcon: "folder",
    emptyDesc: "在 Deskmate 中添加或打开一个项目后，即可在这里浏览文件树与预览文档。",
    loadingTitle: "正在读取项目目录…",
    acceptsTarget: (t) => t.kind === "file",
    canAcceptEvent: (ev) => shouldAcceptOpen(ev, followState),
    pendingHint: (ev) => (ev.target.kind === "file" ? ev.target.path : undefined),
    onModeChange: (m) => {
        const ok = m === "ready";
        stage.hidden = !ok;
        overlayStage.hidden = ok;
        topbarSep.hidden = !ok;
        crumbsCtrl.rootEl.hidden = !ok;
        followBtn.disabled = !ok;
        toggleTreeBtn.disabled = !ok;
        syncToolButtons();
    },
    onProjectReset: () => crumbsCtrl.close(),
    loadProject: async (projectId, keepSelection, token) => {
        const savedUi = readProjectUiState(uiStateRaw, projectId);
        let prevExpanded = keepSelection ? [...treeStore.expanded] : [];
        if (!keepSelection) {
            treeStore.reset();
            currentLoaded = null;
            currentFilePath = null;
            fileViewTab = "content";
            filterQuery = "";
            treePane.clearFilter();
            if (savedUi.treeWidth !== undefined)
                treePane.setTreeWidth(savedUi.treeWidth);
            if (savedUi.treeOpen !== undefined) {
                treeOpenWide = savedUi.treeOpen;
                syncLayout();
            }
            prevExpanded = savedUi.expanded ?? [];
            for (const d of prevExpanded)
                treeStore.expanded.add(d);
            savedLastFile = savedUi.lastFile ?? null;
        }
        try {
            const rootListing = await ctx.workspace.list(projectId, "");
            if (host.isStale(token, projectId))
                return "other";
            treeStore.setListing("", rootListing);
        }
        catch (err) {
            if (host.isStale(token, projectId))
                return "other";
            if (isNotGrantedError(err))
                return "unauthorized";
            host.setMode("error");
            overlayStage.replaceChildren(buildStateView({
                iconName: "alert", tone: "danger", title: "读取项目失败",
                desc: formatApiError(err, "请确认项目目录存在且可读。"),
                extra: [iconButton("refresh", "重试读取项目", () => void host.reloadProject(false))],
            }));
            return "other";
        }
        const [gitignoreRes] = await Promise.all([
            ctx.workspace.read(projectId, ".gitignore", { maxBytes: 64 * 1024 }).catch(() => null),
            refreshGitStatus(projectId),
            ...prevExpanded.map((dir) => fetchDir(projectId, dir)),
        ]);
        if (host.isStale(token, projectId))
            return "other";
        ignoreRules = gitignoreRes && !gitignoreRes.binary ? parseGitIgnore(gitignoreRes.text) : [];
        treeStore.setIgnoreRules(ignoreRules);
        rebuildTreeRows(keepSelection);
        return "ready";
    },
    onDefaultAfterLoad: async (_pid, keepSelection) => {
        const prevFile = keepSelection ? currentFilePath : savedLastFile;
        savedLastFile = null;
        if (prevFile && await openFile(prevFile, { preserveScroll: keepSelection }))
            return;
        const firstFile = pickInitialFile(flatRows);
        if (firstFile)
            await openFile(firstFile.path, { preserveScroll: false });
        else {
            crumbsCtrl.render("");
            previewView.renderEmpty();
            syncToolButtons();
        }
    },
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "file")
            await revealAndOpenFile(ev.target.path, { ...(ev.target.line ? { line: ev.target.line } : {}), source: ev.source });
    },
    onInvalidation: (projectId, notice) => void handleInvalidation(projectId, notice),
    readView: () => {
        if (host.mode !== "ready" || !host.currentProject)
            return null;
        const lines = previewView.getVisibleLines(), selection = currentSelectionText();
        return {
            page: "files", project: host.currentProject, projectName: host.projCtrl.nameOf(host.currentProject),
            ...(currentFilePath ? { path: currentFilePath } : {}), ...(lines ? { lines } : {}), ...(selection ? { selection } : {}),
        };
    },
});
const crumbsCtrl = new BreadcrumbController({
    getListing: async (dir) => {
        const pid = host.currentProject;
        if (!pid)
            return undefined;
        const cached = treeStore.listings.get(dir);
        if (cached)
            return cached;
        try {
            const listing = await ctx.workspace.list(pid, dir);
            if (pid !== host.currentProject)
                return undefined;
            treeStore.setListing(dir, listing);
            return listing;
        }
        catch {
            return undefined;
        }
    },
    onSelectDir: async (fullPath) => {
        if (!host.currentProject)
            return;
        onUserInteract();
        for (const d of treeStore.expandAncestors(`${fullPath}/_`))
            await fetchDir(host.currentProject, d);
        treeStore.selectedPath = fullPath;
        rebuildTreeRows(true);
        const idx = flatRows.findIndex((r) => r.path === fullPath);
        if (idx >= 0)
            treePane.scrollToIndex(idx);
    },
    onSelectFile: async (fullPath) => { onUserInteract(); await revealAndOpenFile(fullPath, { source: "user" }); },
});
const previewView = new FilesPreviewView({
    resolveImageUrl: (relPath) => (host.currentProject ? ctx.workspace.contentUrl(host.currentProject, relPath) : ""),
    onOpenInternalFile: (relPath, line) => { onUserInteract(); void revealAndOpenFile(relPath, { ...(line ? { line } : {}), source: "user" }); },
    onScrollSettle: () => host.scheduleView(150),
    onUserInteract,
});
const treePane = new FilesTreePane({
    onFilterChange: (q) => { filterQuery = q; rebuildTreeRows(false); },
    onToggleIgnored: () => {
        settings = { ...settings, showIgnored: !settings.showIgnored };
        void ctx.settings.set?.("showIgnored", settings.showIgnored).catch(() => { });
        syncToolButtons();
        rebuildTreeRows(true);
    },
    onCollapseAll: () => { treeStore.collapseAll(); rebuildTreeRows(false); persistUiState(host.currentProject); },
    onDismissDrawer: () => { drawerOpen = false; syncLayout(); },
    onToggleDir: (dirPath) => void toggleDirectory(dirPath),
    onSelectFile: (filePath) => { void openFile(filePath, { preserveScroll: false, animateSwap: true }); if (isNarrow) {
        drawerOpen = false;
        syncLayout();
    } },
    onWidthCommit: () => persistUiState(host.currentProject),
    onUserInteract,
});
topActions.append(fileViewSeg, mdSeg, followBtn, wrapBtn, refreshBtn, toggleTreeBtn);
topbar.append(host.projCtrl.wrapEl, topbarSep, crumbsCtrl.rootEl, topActions);
stage.append(previewView.rootEl, treePane.resizerEl, treePane.scrimEl, treePane.paneEl);
app.append(topbar, stage, overlayStage);
document.body.replaceChildren(app);
globalThis.__WORKSPACE_METRICS__ = () => {
    const pm = previewView.getMetrics();
    return { treeTotalRows: flatRows.length, treeMountedRows: treePane.mountedRowCount(), previewTotalLines: pm.totalLines, previewMountedLines: pm.mountedLines, followMode: followVisualMode(followState) };
};
const onKeyDown = (ev) => {
    if (ev.key !== "Escape")
        return;
    if (crumbsCtrl.isOpen)
        crumbsCtrl.close();
    else if (isNarrow && drawerOpen) {
        drawerOpen = false;
        syncLayout();
    }
};
document.addEventListener("keydown", onKeyDown);
const stopBreakpoint = bindWidthBreakpoint(app, ctx, NARROW_BREAKPOINT, (narrow) => {
    isNarrow = narrow;
    if (isNarrow)
        drawerOpen = false;
    syncLayout();
    crumbsCtrl.rerender();
});
function setFileViewTab(next) { if (fileViewTab === next || !currentFilePath)
    return; fileViewTab = next; syncToolButtons(); renderCurrentPreview(false, true); host.pushViewNow(); }
function setMdMode(next) { if (mdMode === next)
    return; mdMode = next; syncToolButtons(); renderCurrentPreview(false, true); host.pushViewNow(); }
function syncFollowButton() {
    const vm = followVisualMode(followState);
    followBtn.classList.toggle("is-on", vm === "on");
    followBtn.classList.toggle("is-paused", vm === "paused");
    followBtn.setAttribute("aria-pressed", vm === "on" ? "true" : vm === "paused" ? "mixed" : "false");
    followBtn.replaceChildren(icon(vm === "paused" ? "follow-paused" : "follow"));
    const label = vm === "on" ? "正在跟随副手打开的文件（点击关闭）" : vm === "paused" ? "跟随已暂停（手动浏览中，点击恢复跟随）" : "跟随已关闭（点击开启自动跟随副手）";
    followBtn.title = label;
    followBtn.setAttribute("aria-label", label);
}
function syncToolButtons() {
    const ready = host.mode === "ready" && Boolean(currentFilePath);
    const ok = currentLoaded?.status === "ok" ? currentLoaded : null;
    const isMd = ok?.previewer.id === "markdown" && !ok.data.plainFallback;
    const isCodeLike = ok?.previewer.id === "code" || ok?.previewer.id === "markdown";
    fileViewSeg.hidden = !ready;
    contentTabBtn.classList.toggle("is-active", fileViewTab === "content");
    contentTabBtn.setAttribute("aria-pressed", String(fileViewTab === "content"));
    diffTabBtn.classList.toggle("is-active", fileViewTab === "diff");
    diffTabBtn.setAttribute("aria-pressed", String(fileViewTab === "diff"));
    diffTabBtn.classList.toggle("has-changes", Boolean(currentFilePath && pickGitDiffForPath(gitStatus, currentFilePath)));
    const showMdSeg = ready && fileViewTab === "content" && isMd;
    mdSeg.hidden = !showMdSeg;
    mdRenderBtn.classList.toggle("is-active", mdMode === "rendered");
    mdRenderBtn.setAttribute("aria-pressed", String(mdMode === "rendered"));
    mdSourceBtn.classList.toggle("is-active", mdMode === "source");
    mdSourceBtn.setAttribute("aria-pressed", String(mdMode === "source"));
    wrapBtn.hidden = !(ready && fileViewTab === "content" && isCodeLike && (!showMdSeg || mdMode === "source"));
    wrapBtn.classList.toggle("is-on", settings.wordWrap);
    wrapBtn.setAttribute("aria-pressed", String(settings.wordWrap));
    treePane.syncIgnoredButton(settings.showIgnored);
}
function syncLayout() {
    app.classList.toggle("is-narrow", isNarrow);
    const shown = isNarrow ? drawerOpen : treeOpenWide;
    treePane.syncLayout(isNarrow, treeOpenWide, drawerOpen);
    toggleTreeBtn.classList.toggle("is-on", shown);
    toggleTreeBtn.setAttribute("aria-pressed", String(shown));
    toggleTreeBtn.title = shown ? "收起文件树" : "展开文件树";
    toggleTreeBtn.setAttribute("aria-label", toggleTreeBtn.title);
}
function renderCurrentPreview(preserveScroll, animateSwap) {
    if (fileViewTab === "diff" && host.currentProject && currentFilePath) {
        void previewView.renderGitDiff(ctx, host.currentProject, currentFilePath, gitStatus, previewAbort?.signal);
        return;
    }
    previewView.renderContent(currentLoaded, {
        mode: mdMode, wordWrap: settings.wordWrap, preserveScroll,
        savedScrollTop: preserveScroll ? previewView.getScrollTop() : 0, animateSwap,
    });
}
const flattenOpts = () => ({
    fileDecorations: gitStatus.fileDecorations, dirtyDirs: gitStatus.dirtyDirs, dirtyDirCounts: gitStatus.dirtyDirCounts,
    ignoredPaths: gitStatus.ignoredPaths, ignoreRules, showIgnored: settings.showIgnored, showHidden: settings.showHidden, filter: filterQuery,
});
function rebuildTreeRows(preserveScroll) {
    flatRows = treeStore.flatten(flattenOpts());
    treePane.renderRows(flatRows, treeStore.selectedPath, gitStatus.totalChanges, preserveScroll);
}
async function fetchDir(projectId, dir) {
    const had = treeStore.hasListing(dir);
    if (!had) {
        treeStore.setLoading(dir, true);
        rebuildTreeRows(true);
    }
    try {
        const listing = await ctx.workspace.list(projectId, dir);
        if (projectId !== host.currentProject)
            return false;
        treeStore.setListing(dir, listing);
        rebuildTreeRows(true);
        return true;
    }
    catch (err) {
        if (!had)
            treeStore.setLoading(dir, false);
        if (isNotGrantedError(err)) {
            host.showUnauthorized(projectId);
            return false;
        }
        if (dir && isNotFoundError(err)) {
            treeStore.expanded.delete(dir);
            treeStore.listings.delete(dir);
        }
        else if (!had)
            treeStore.setDirError(dir, formatApiError(err, "目录读取失败"));
        rebuildTreeRows(true);
        return false;
    }
}
async function toggleDirectory(dir) {
    if (!host.currentProject)
        return;
    const { rows, needsLoad } = treeStore.toggleDirInRows(flatRows, dir, flattenOpts());
    flatRows = rows;
    treePane.renderRows(flatRows, treeStore.selectedPath, gitStatus.totalChanges, true);
    persistUiState(host.currentProject);
    if (needsLoad)
        await fetchDir(host.currentProject, dir);
}
async function revealAndOpenFile(rawPath, opts) {
    const projectId = host.currentProject, relPath = normalizeRelPath(rawPath);
    if (!projectId || !relPath)
        return;
    const existingDirs = new Set(treeStore.listings.keys());
    for (const dir of ancestorDirs(relPath)) {
        if (projectId !== host.currentProject || host.mode !== "ready")
            return;
        if (dir)
            treeStore.expanded.add(dir);
        if (treeStore.hasListing(dir) || await fetchDir(projectId, dir))
            existingDirs.add(dir);
        else {
            if (dir)
                treeStore.expanded.delete(dir);
            break;
        }
    }
    if (projectId !== host.currentProject || host.mode !== "ready")
        return;
    rebuildTreeRows(true);
    if (isMarkdownFile(relPath))
        mdMode = opts.line ? "source" : "rendered";
    fileViewTab = "content";
    const found = await openFile(relPath, { preserveScroll: false, ...(opts.line ? { line: opts.line } : {}), animateSwap: opts.source !== "follow" });
    if (projectId !== host.currentProject || host.mode !== "ready")
        return;
    const targetPath = found ? relPath : nearestExistingDir(relPath, existingDirs);
    if (!found) {
        treeStore.selectedPath = targetPath || null;
        treePane.setSelectedPath(treeStore.selectedPath);
    }
    const idx = targetPath ? flatRows.findIndex((r) => r.path === targetPath) : -1;
    if (idx >= 0)
        treePane.scrollToIndex(idx);
    if (found && opts.source === "follow")
        treePane.flashPath(relPath);
}
/** 通过预览器登记表打开文件（约 20 行主流程）。 */
async function openFile(relPath, opts) {
    const projectId = host.currentProject;
    if (!projectId)
        return false;
    const token = ++previewToken;
    previewAbort?.abort();
    const ctrl = (previewAbort = new AbortController());
    const savedScrollTop = opts.preserveScroll ? previewView.getScrollTop() : 0;
    treeStore.selectedPath = relPath;
    treePane.setSelectedPath(relPath);
    const loaded = await loadPreview({ ctx, projectId, path: relPath, bustImageCache: opts.preserveScroll, signal: ctrl.signal });
    if (ctrl.signal.aborted || token !== previewToken || projectId !== host.currentProject || loaded.status === "aborted")
        return false;
    if (loaded.status === "unauthorized") {
        host.showUnauthorized(projectId);
        return false;
    }
    currentLoaded = loaded;
    currentFilePath = relPath;
    if (!opts.preserveScroll) {
        fileViewTab = "content";
        if (isMarkdownFile(relPath))
            mdMode = opts.line ? "source" : "rendered";
    }
    crumbsCtrl.render(relPath);
    syncToolButtons();
    renderCurrentPreview(opts.preserveScroll, Boolean(opts.animateSwap));
    if (loaded.status === "ok" && opts.line && fileViewTab === "content")
        previewView.scrollToLine(opts.line);
    if (loaded.status === "ok")
        persistUiState(projectId);
    host.pushViewNow();
    return loaded.status === "ok";
}
async function handleInvalidation(projectId, notice) {
    if (projectId !== host.currentProject || host.mode !== "ready")
        return;
    const plan = treeStore.planInvalidation(notice, currentFilePath);
    const tasks = [];
    if (plan.reloadGit)
        tasks.push(refreshGitStatus(projectId));
    for (const dir of plan.reloadDirs)
        tasks.push(fetchDir(projectId, dir));
    if (plan.reloadOpenFile && currentFilePath)
        tasks.push(openFile(currentFilePath, { preserveScroll: true }));
    await Promise.all(tasks);
}
async function refreshGitStatus(projectId) {
    if (lastSharedStatusProject === projectId && Date.now() - lastSharedStatusAt < 400)
        return;
    try {
        const raw = await ctx.git.status(projectId);
        if (projectId === host.currentProject) {
            gitStatus = classifyGitStatus(raw);
            void ctx.broadcast(GIT_STATUS_TOPIC, { project: projectId, status: raw }).catch(() => { });
        }
    }
    catch {
        if (projectId === host.currentProject)
            gitStatus = classifyGitStatus(null);
    }
    syncToolButtons();
    rebuildTreeRows(true);
}
const offGitStatus = ctx.onMessage(GIT_STATUS_TOPIC, (data) => {
    const parsed = parseGitStatusMessage(data);
    if (!parsed || parsed.project !== host.currentProject)
        return;
    lastSharedStatusProject = parsed.project;
    lastSharedStatusAt = Date.now();
    gitStatus = classifyGitStatus(parsed.status);
    syncToolButtons();
    rebuildTreeRows(true);
});
ctx.settings.onChange((values) => {
    const prevWrap = settings.wordWrap;
    settings = readSettings(values);
    syncToolButtons();
    rebuildTreeRows(true);
    if (prevWrap !== settings.wordWrap)
        renderCurrentPreview(true, false);
});
ctx.onDispose?.(() => {
    if (saveUiTimer !== null)
        clearTimeout(saveUiTimer);
    previewAbort?.abort();
    offGitStatus();
    host.dispose();
    document.removeEventListener("keydown", onKeyDown);
    crumbsCtrl.dispose();
    treePane.dispose();
    previewView.dispose();
    stopBreakpoint();
});
syncToolButtons();
syncLayout();
await host.start(async () => {
    const [followRaw, savedUiAll] = await Promise.all([
        ctx.data.read(FOLLOW_ENABLED_KEY).catch(() => true),
        ctx.data.read(PROJECT_UI_STATE_KEY).catch(() => null),
    ]);
    uiStateRaw = savedUiAll;
    followState = { enabled: readFollowEnabled(followRaw), paused: false };
    syncFollowButton();
});
