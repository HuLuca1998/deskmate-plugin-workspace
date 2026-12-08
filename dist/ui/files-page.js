import { buildImageContentUrl, pickInitialFile, prepareTextPreview, } from "../core/files-state.js";
import { isPreviewImage } from "../core/format.js";
import { classifyGitStatus } from "../core/git-status.js";
import { shouldStartWatch } from "../core/git-view.js";
import { readSettings } from "../core/settings.js";
import { FileTreeStore, parseGitIgnore, } from "../core/tree.js";
import { connect, isNotFoundError, isNotGrantedError, isTooLargeError, } from "../sdk/deskmate.js";
import { BreadcrumbController } from "./files-crumbs.js";
import { FilesPreviewView } from "./files-preview.js";
import { FilesTreePane } from "./files-tree-pane.js";
import { el, iconButton } from "./icons.js";
import { buildAuthGate, buildEmptyCard, ProjectController } from "./project-bar.js";
const NARROW_BREAKPOINT = 560;
const ctx = await connect();
let settings = readSettings(ctx.settings.get());
let mode = "loading";
let currentProject = null;
let gitStatus = classifyGitStatus(null);
let ignoreRules = [];
let filterQuery = "";
let treeOpenWide = true;
let drawerOpen = false;
let isNarrow = window.innerWidth < NARROW_BREAKPOINT;
let currentPreview = null;
let flatRows = [];
let unwatch = null;
let watchedProject = null;
let loadToken = 0;
let previewToken = 0;
const treeStore = new FileTreeStore();
// —— 顶层 DOM 与子视图装配 ——
const app = el("div", "app-shell");
const topbar = el("header", "topbar");
const topActions = el("div", "topbar-actions");
const wrapBtn = iconButton("wrap", "切换代码自动换行", () => {
    settings = { ...settings, wordWrap: !settings.wordWrap };
    void ctx.settings.set?.("wordWrap", settings.wordWrap).catch(() => { });
    syncToolButtons();
    previewView.render(currentPreview, settings.wordWrap, true, previewView.getScrollTop());
});
const refreshBtn = iconButton("refresh", "刷新当前项目与文件", () => {
    if (currentProject)
        void loadProject(currentProject, true);
});
const toggleTreeBtn = iconButton("sidebar-right", "展开或收起右侧文件树", () => {
    if (isNarrow)
        drawerOpen = !drawerOpen;
    else
        treeOpenWide = !treeOpenWide;
    syncLayout();
});
const projCtrl = new ProjectController(ctx, (nextId) => {
    void switchProject(nextId);
});
const crumbsCtrl = new BreadcrumbController({
    getListing: async (dir) => {
        if (!currentProject)
            return undefined;
        const projectId = currentProject;
        const cached = treeStore.listings.get(dir);
        if (cached)
            return cached;
        try {
            const listing = await ctx.workspace.list(projectId, dir);
            if (projectId !== currentProject)
                return undefined;
            treeStore.setListing(dir, listing);
            return listing;
        }
        catch {
            return undefined;
        }
    },
    onSelectDir: async (fullPath) => {
        if (!currentProject)
            return;
        const missing = treeStore.expandAncestors(`${fullPath}/_`);
        for (const d of missing)
            await fetchDir(currentProject, d);
        treeStore.selectedPath = fullPath;
        rebuildTreeRows(true);
        const idx = flatRows.findIndex((r) => r.path === fullPath);
        if (idx >= 0)
            treePane.scrollToIndex(idx);
    },
    onSelectFile: async (fullPath) => {
        await revealAndOpenFile(fullPath);
    },
});
const previewView = new FilesPreviewView();
const treePane = new FilesTreePane({
    onFilterChange: (q) => {
        filterQuery = q;
        rebuildTreeRows(false);
    },
    onToggleIgnored: () => {
        settings = { ...settings, showIgnored: !settings.showIgnored };
        void ctx.settings.set?.("showIgnored", settings.showIgnored).catch(() => { });
        syncToolButtons();
        rebuildTreeRows(true);
    },
    onCollapseAll: () => {
        treeStore.collapseAll();
        rebuildTreeRows(false);
    },
    onDismissDrawer: () => {
        drawerOpen = false;
        syncLayout();
    },
    onToggleDir: (dirPath) => {
        void toggleDirectory(dirPath);
    },
    onSelectFile: (filePath) => {
        void openFile(filePath, false);
        if (isNarrow) {
            drawerOpen = false;
            syncLayout();
        }
    },
});
const topbarSep = el("span", "topbar-sep");
topActions.append(wrapBtn, refreshBtn, toggleTreeBtn);
topbar.append(projCtrl.wrapEl, topbarSep, crumbsCtrl.rootEl, topActions);
const stage = el("main", "files-stage");
stage.append(previewView.rootEl, treePane.resizerEl, treePane.scrimEl, treePane.paneEl);
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
app.append(topbar, stage, overlayStage);
document.body.replaceChildren(app);
// 暴露只读运行指标，方便本地验证脚本核对 5 万文件时的同屏 DOM 行数
globalThis.__WORKSPACE_METRICS__ = () => ({
    treeTotalRows: flatRows.length,
    treeMountedRows: treePane.mountedRowCount(),
    previewTotalLines: currentPreview?.lines?.length ?? 0,
    previewMountedLines: previewView.mountedLineCount(),
});
// —— 键盘与响应式窄宽切换 ——
const onKeyDown = (ev) => {
    if (ev.key === "Escape") {
        if (crumbsCtrl.isOpen)
            crumbsCtrl.close();
        else if (isNarrow && drawerOpen) {
            drawerOpen = false;
            syncLayout();
        }
    }
};
document.addEventListener("keydown", onKeyDown);
const syncWidth = (width) => {
    const nextNarrow = width < NARROW_BREAKPOINT;
    if (nextNarrow !== isNarrow) {
        isNarrow = nextNarrow;
        if (isNarrow)
            drawerOpen = false;
        syncLayout();
    }
};
const bodyResize = new ResizeObserver((entries) => {
    syncWidth(entries[0]?.contentRect.width ?? window.innerWidth);
});
bodyResize.observe(app);
ctx.ui.onFrame((f) => syncWidth(f.width));
function syncToolButtons() {
    wrapBtn.classList.toggle("is-on", settings.wordWrap);
    treePane.syncIgnoredButton(settings.showIgnored);
}
function syncLayout() {
    app.classList.toggle("is-narrow", isNarrow);
    const treeShown = isNarrow ? drawerOpen : treeOpenWide;
    treePane.syncLayout(isNarrow, treeOpenWide, drawerOpen);
    toggleTreeBtn.classList.toggle("is-on", treeShown);
    toggleTreeBtn.title = treeShown ? "收起文件树" : "展开文件树";
    toggleTreeBtn.setAttribute("aria-label", toggleTreeBtn.title);
}
function setMode(next) {
    mode = next;
    const ready = next === "ready";
    stage.hidden = !ready;
    overlayStage.hidden = ready;
    topbarSep.hidden = !ready;
    crumbsCtrl.rootEl.hidden = !ready;
    wrapBtn.disabled = !ready;
    toggleTreeBtn.disabled = !ready;
}
// —— 目录与文件读取 ——
function rebuildTreeRows(preserveScroll) {
    flatRows = treeStore.flatten({
        fileDecorations: gitStatus.fileDecorations,
        dirtyDirs: gitStatus.dirtyDirs,
        ignoredPaths: gitStatus.ignoredPaths,
        ignoreRules,
        showIgnored: settings.showIgnored,
        showHidden: settings.showHidden,
        filter: filterQuery,
    });
    treePane.renderRows(flatRows, treeStore.selectedPath, gitStatus.totalChanges, preserveScroll);
}
async function fetchDir(projectId, dir) {
    treeStore.setLoading(dir, true);
    rebuildTreeRows(true);
    try {
        const listing = await ctx.workspace.list(projectId, dir);
        if (projectId !== currentProject)
            return;
        treeStore.setListing(dir, listing);
    }
    catch (err) {
        treeStore.setLoading(dir, false);
        if (isNotGrantedError(err)) {
            showUnauthorized(projectId);
            return;
        }
    }
    rebuildTreeRows(true);
}
async function toggleDirectory(dir) {
    if (!currentProject)
        return;
    const { needsLoad } = treeStore.toggleDir(dir);
    rebuildTreeRows(true);
    if (needsLoad)
        await fetchDir(currentProject, dir);
}
async function revealAndOpenFile(relPath) {
    if (!currentProject)
        return;
    const missing = treeStore.expandAncestors(relPath);
    for (const d of missing)
        await fetchDir(currentProject, d);
    await openFile(relPath, false);
    const idx = flatRows.findIndex((r) => r.path === relPath);
    if (idx >= 0)
        treePane.scrollToIndex(idx);
}
async function openFile(relPath, preserveScroll) {
    if (!currentProject)
        return;
    const projectId = currentProject;
    const token = ++previewToken;
    const savedScrollTop = preserveScroll ? previewView.getScrollTop() : 0;
    treeStore.selectedPath = relPath;
    rebuildTreeRows(true);
    if (isPreviewImage(relPath)) {
        const baseUrl = ctx.workspace.contentUrl(projectId, relPath);
        const imgUrl = buildImageContentUrl(baseUrl, preserveScroll ? Date.now() : undefined);
        let size;
        try {
            const stats = await ctx.workspace.stat(projectId, [relPath]);
            const st = stats[0];
            if (st && !("missing" in st))
                size = st.size;
        }
        catch {
            /* 仅展示图片本体 */
        }
        if (token !== previewToken || projectId !== currentProject)
            return;
        currentPreview = {
            path: relPath,
            kind: "image",
            imageUrl: imgUrl,
            ...(size !== undefined ? { size } : {}),
        };
        crumbsCtrl.render(currentPreview.path);
        previewView.render(currentPreview, settings.wordWrap, false);
        return;
    }
    try {
        const res = await ctx.workspace.read(projectId, relPath);
        if (token !== previewToken || projectId !== currentProject)
            return;
        if (res.binary) {
            currentPreview = { path: relPath, kind: "binary", size: res.size };
        }
        else {
            const prepared = prepareTextPreview(relPath, res.text);
            currentPreview = {
                path: relPath,
                kind: "text",
                ...prepared,
                size: res.size,
                truncated: res.truncated,
            };
        }
    }
    catch (err) {
        if (token !== previewToken || projectId !== currentProject)
            return;
        if (isNotGrantedError(err)) {
            showUnauthorized(projectId);
            return;
        }
        if (isTooLargeError(err)) {
            currentPreview = { path: relPath, kind: "too-large" };
        }
        else if (isNotFoundError(err)) {
            currentPreview = { path: relPath, kind: "missing" };
        }
        else {
            currentPreview = {
                path: relPath,
                kind: "error",
                errorText: err instanceof Error ? err.message : "读取文件失败",
            };
        }
    }
    crumbsCtrl.render(currentPreview.path);
    previewView.render(currentPreview, settings.wordWrap, preserveScroll, savedScrollTop);
}
// —— 监听、项目生命周期与省电 ——
function stopWatch() {
    if (unwatch) {
        unwatch();
        unwatch = null;
    }
    watchedProject = null;
}
function startWatch(projectId) {
    const visible = ctx.ui.visible();
    if (!visible) {
        stopWatch();
        return;
    }
    if (!shouldStartWatch(watchedProject, projectId, visible))
        return;
    stopWatch();
    watchedProject = projectId;
    unwatch = ctx.workspace.watch(projectId, (notice) => {
        void handleInvalidation(projectId, notice);
    });
}
async function handleInvalidation(projectId, notice) {
    if (projectId !== currentProject || mode !== "ready")
        return;
    const plan = treeStore.planInvalidation(notice, currentPreview?.path ?? null);
    const tasks = [];
    if (plan.reloadGit)
        tasks.push(refreshGitStatus(projectId));
    for (const dir of plan.reloadDirs)
        tasks.push(fetchDir(projectId, dir));
    if (plan.reloadOpenFile && currentPreview?.path) {
        tasks.push(openFile(currentPreview.path, true));
    }
    await Promise.all(tasks);
}
async function refreshGitStatus(projectId) {
    try {
        const raw = await ctx.git.status(projectId);
        if (projectId !== currentProject)
            return;
        gitStatus = classifyGitStatus(raw);
    }
    catch {
        if (projectId !== currentProject)
            return;
        gitStatus = classifyGitStatus(null);
    }
    rebuildTreeRows(true);
}
function showUnauthorized(projectId) {
    stopWatch();
    setMode("unauthorized");
    const proj = projCtrl.projects.find((p) => p.id === projectId);
    overlayStage.replaceChildren(buildAuthGate({
        projectName: proj?.name ?? projectId,
        onRequest: async () => {
            const granted = await ctx.workspace.request(projectId);
            if (granted && projectId === currentProject) {
                await loadProject(projectId, false);
            }
            return granted;
        },
    }));
}
async function loadProject(projectId, keepSelection) {
    const token = ++loadToken;
    const prevFile = keepSelection ? currentPreview?.path ?? null : null;
    const prevExpanded = keepSelection ? [...treeStore.expanded] : [];
    stopWatch();
    if (!keepSelection) {
        treeStore.reset();
        currentPreview = null;
        filterQuery = "";
        treePane.clearFilter();
    }
    setMode("loading");
    overlayStage.replaceChildren(el("div", "state-center muted", "正在读取项目目录…"));
    try {
        const rootListing = await ctx.workspace.list(projectId, "");
        if (token !== loadToken || projectId !== currentProject)
            return;
        treeStore.setListing("", rootListing);
    }
    catch (err) {
        if (token !== loadToken || projectId !== currentProject)
            return;
        if (isNotGrantedError(err)) {
            showUnauthorized(projectId);
            return;
        }
        setMode("empty-projects");
        overlayStage.replaceChildren(buildEmptyCard({
            iconName: "alert",
            title: "读取项目失败",
            desc: err instanceof Error ? err.message : "请确认项目目录存在且可读。",
        }));
        return;
    }
    const [gitignoreRes] = await Promise.all([
        ctx.workspace.read(projectId, ".gitignore", { maxBytes: 64 * 1024 }).catch(() => null),
        refreshGitStatus(projectId),
        ...prevExpanded.map((dir) => fetchDir(projectId, dir)),
    ]);
    if (token !== loadToken || projectId !== currentProject)
        return;
    ignoreRules = gitignoreRes && !gitignoreRes.binary ? parseGitIgnore(gitignoreRes.text) : [];
    setMode("ready");
    rebuildTreeRows(keepSelection);
    startWatch(projectId);
    if (prevFile) {
        await openFile(prevFile, true);
    }
    else {
        const firstFile = pickInitialFile(flatRows);
        if (firstFile) {
            await openFile(firstFile.path, false);
        }
        else {
            crumbsCtrl.render("");
            previewView.render(null, settings.wordWrap, false);
        }
    }
}
async function switchProject(projectId) {
    currentProject = projectId;
    crumbsCtrl.close();
    if (!projectId) {
        stopWatch();
        setMode("empty-projects");
        overlayStage.replaceChildren(buildEmptyCard({
            iconName: "folder",
            title: "还没有打开的项目",
            desc: "在 Deskmate 中添加或打开一个项目后，即可在这里浏览文件树与预览代码。",
        }));
        return;
    }
    await loadProject(projectId, false);
}
ctx.ui.onVisibility((vis) => {
    if (!currentProject || mode !== "ready")
        return;
    if (!vis) {
        stopWatch();
    }
    else {
        startWatch(currentProject);
        void handleInvalidation(currentProject, {
            project: currentProject,
            epoch: 0,
            seq: 0,
            invalidatedDirs: [],
            invalidatedFiles: [],
            dirsOnly: false,
            git: { worktree: true, shared: true },
            resyncRequired: true,
        });
    }
});
ctx.settings.onChange((values) => {
    const prevWrap = settings.wordWrap;
    settings = readSettings(values);
    syncToolButtons();
    rebuildTreeRows(true);
    if (prevWrap !== settings.wordWrap) {
        previewView.render(currentPreview, settings.wordWrap, true, previewView.getScrollTop());
    }
});
ctx.onDispose?.(() => {
    stopWatch();
    document.removeEventListener("keydown", onKeyDown);
    crumbsCtrl.dispose();
    treePane.dispose();
    previewView.dispose();
    bodyResize.disconnect();
});
syncToolButtons();
syncLayout();
const initialProject = await projCtrl.init();
await switchProject(initialProject);
