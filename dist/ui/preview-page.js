/**
 * 预览会话视图入口（preview.html）：
 * - 接收对话/树/Git 经 ctx.open 送来的 file 与 gitDiff 目标；
 * - 顶栏：面包屑（点目录广播 reveal-dir 在树里定位）+ 「内容 / 改动」、Markdown「渲染 / 源码」、跟随（含暂停恢复提示）、自动换行/刷新（窄屏收进更多）；
 * - 切文件时向同对话广播 active-file，并按「对话 + 视图」在 ctx.data 记住最近文件、当前文件与滚动位置（LRU 50）。
 */
import { clampPopoverLeft } from "../core/files-state.js";
import { normalizeRelPath } from "../core/format.js";
import { classifyGitStatus } from "../core/git-status.js";
import { isMarkdownFile } from "../core/markdown.js";
import { FOLLOW_ENABLED_KEY, followVisualMode, pauseFollowOnInteraction, pickGitDiffForPath, readFollowEnabled, shouldAcceptOpen, toggleFollowState, } from "../core/open-follow.js";
import { ACTIVE_FILE_QUERY_TOPIC, ACTIVE_FILE_TOPIC, parsePreviewSessionState, PREVIEW_VIEW_STATE_KEY, pushRecentFile, REVEAL_DIR_TOPIC, } from "../core/session-state.js";
import { readSettings } from "../core/settings.js";
import { connect } from "../sdk/deskmate.js";
import { el, icon, iconButton } from "./icons.js";
import { currentSelectionText, dismissPopover, observeSize, PersistedBucket, SessionViewHost } from "./page-runtime.js";
import { PreviewBreadcrumbs } from "./preview-crumbs.js";
import { loadPreview, PreviewStageView } from "./preview-stage.js";
const NARROW_BAR_WIDTH = 420;
const ctx = await connect();
let settings = readSettings(ctx.settings.get());
let gitStatus = classifyGitStatus(null);
let currentLoaded = null;
let currentFilePath = null;
let currentCommitOid = null;
let activeTab = "content";
let mdMode = "rendered";
let followState = { enabled: true, paused: false };
let recentFiles = [];
let restoredState;
let previewToken = 0;
let previewAbort = null;
let isNarrowBar = window.innerWidth < NARROW_BAR_WIDTH;
let morePopover = null;
const app = el("div", "app-shell preview-shell");
const topbar = el("header", "view-bar preview-bar");
const topActions = el("div", "view-bar-actions");
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
const makeSeg = (label, ...btns) => {
    const g = el("div", "seg-pill");
    g.setAttribute("role", "group");
    g.setAttribute("aria-label", label);
    g.hidden = true;
    g.append(...btns);
    return g;
};
const contentTabBtn = iconButton("file-code", "查看文件内容", () => setTab("content"), "seg-pill-btn");
const diffTabBtn = iconButton("git-diff", "查看此文件对 HEAD 的改动", () => setTab("diff"), "seg-pill-btn");
const fileViewSeg = makeSeg("预览模式切换", contentTabBtn, diffTabBtn);
fileViewSeg.classList.add("file-view-seg");
const mdRenderBtn = iconButton("book-open", "Markdown 渲染预览", () => setMdMode("rendered"), "seg-pill-btn");
const mdSourceBtn = iconButton("code", "查看 Markdown 源码", () => setMdMode("source"), "seg-pill-btn");
const mdSeg = makeSeg("Markdown 视图模式", mdRenderBtn, mdSourceBtn);
const followBtn = document.createElement("button");
followBtn.type = "button";
followBtn.className = "ibtn follow-btn";
followBtn.addEventListener("click", () => {
    const { next, persistEnabled } = toggleFollowState(followState);
    followState = next;
    if (persistEnabled !== null)
        void ctx.data.write(FOLLOW_ENABLED_KEY, persistEnabled).catch(() => { });
    syncFollowButton();
});
const wrapBtn = iconButton("wrap", "切换代码自动换行", () => toggleWordWrap());
const refreshBtn = iconButton("refresh", "刷新当前文件与改动", () => {
    if (currentFilePath)
        void openFile(currentFilePath, { preserveScroll: true, tab: activeTab });
    void host.requestGitStatus(0, 0);
});
const moreBtn = iconButton("more", "更多预览选项", (ev) => {
    ev.stopPropagation();
    if (morePopover)
        closeMoreMenu();
    else
        openMoreMenu();
});
const onUserInteract = () => {
    const next = pauseFollowOnInteraction(followState);
    if (next !== followState) {
        followState = next;
        syncFollowButton();
    }
};
const crumbs = new PreviewBreadcrumbs({
    onLocateDir: (dirPath) => {
        if (!host.session)
            return;
        void ctx.broadcast(REVEAL_DIR_TOPIC, { session: host.session, project: host.project, path: dirPath }).catch(() => { });
    },
    onLocateFile: (filePath) => {
        if (!host.session)
            return;
        void ctx.broadcast(ACTIVE_FILE_TOPIC, { session: host.session, project: host.project, path: filePath, source: "user" }).catch(() => { });
    },
});
const stageView = new PreviewStageView({
    resolveImageUrl: (relPath) => (host.project ? ctx.workspace.contentUrl(host.project, relPath) : ""),
    onOpenInternalFile: (relPath, line) => {
        onUserInteract();
        void openFile(relPath, { preserveScroll: false, ...(line ? { line } : {}), source: "user" });
    },
    onScrollSettle: () => { host.scheduleView(150); persistState(); },
    onUserInteract,
});
const host = new SessionViewHost({
    ctx,
    viewId: "preview",
    overlayEl: overlayStage,
    emptyIcon: "code",
    loadingTitle: "正在准备预览…",
    acceptsTarget: (t) => t.kind === "file" || t.kind === "gitDiff",
    canAcceptEvent: (ev) => shouldAcceptOpen(ev, followState),
    pendingHint: (ev) => (ev.target.kind === "file" || ev.target.kind === "gitDiff" ? ev.target.path : undefined),
    onModeChange: (m) => {
        const ok = m === "ready";
        topbar.hidden = !ok;
        stageView.rootEl.hidden = !ok;
        overlayStage.hidden = ok;
        if (m === "loading")
            renderPreviewSkeleton();
        syncToolbar();
    },
    loadView: async (projectId, _keepSelection, token) => {
        // 校验本项目是否已授权：探测根目录 stat/list（最小开销）
        try {
            await ctx.workspace.stat(projectId, ["."]);
            if (host.isStale(token))
                return "other";
        }
        catch (err) {
            if (host.isStale(token))
                return "other";
            if (err && typeof err === "object" && (err.code === 40303 || err.message === "err.workspace.notGranted")) {
                return "unauthorized";
            }
        }
        // 错峰拉取 git status（130ms），若同会话 Git 或树已拉完并广播则跳过
        void host.requestGitStatus(130);
        return "ready";
    },
    onDefaultAfterLoad: async (_projectId, keepSelection) => {
        if (keepSelection && currentFilePath) {
            await openFile(currentFilePath, { preserveScroll: true, tab: activeTab });
            return;
        }
        if (restoredState?.filePath) {
            mdMode = restoredState.mdMode;
            const savedScroll = restoredState.scrollTop;
            const targetTab = restoredState.tab;
            const savedPath = restoredState.filePath;
            restoredState = undefined;
            await openFile(savedPath, { preserveScroll: true, savedScrollTop: savedScroll, tab: targetTab });
            return;
        }
        renderEmpty();
    },
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "file") {
            await openFile(ev.target.path, {
                preserveScroll: false,
                ...(ev.target.line ? { line: ev.target.line } : {}),
                source: ev.source,
                tab: "content",
            });
        }
        else if (ev.target.kind === "gitDiff") {
            // 确保拿到最新 git status 以便立刻渲染该文件的改动
            await host.requestGitStatus(0, 200);
            await openFile(ev.target.path, { preserveScroll: false, source: ev.source, tab: "diff" });
        }
    },
    onInvalidation: (projectId, notice) => void handleInvalidation(projectId, notice),
    onGitStatus: (raw) => {
        gitStatus = classifyGitStatus(raw);
        syncToolbar();
        if (activeTab === "diff" && currentFilePath && host.mode === "ready") {
            void stageView.renderGitDiff(ctx, host.project, currentFilePath, gitStatus, previewAbort?.signal);
        }
    },
    readView: () => {
        if (host.mode !== "ready")
            return null;
        const lines = stageView.getVisibleLines();
        const selection = currentSelectionText();
        return {
            ...(currentFilePath ? { path: currentFilePath } : {}),
            ...(lines ? { lines } : {}),
            ...(selection ? { selection } : {}),
        };
    },
});
const stateBucket = new PersistedBucket(ctx, PREVIEW_VIEW_STATE_KEY, host.session, parsePreviewSessionState);
function persistState() {
    if (!host.session || host.mode !== "ready")
        return;
    stateBucket.save({
        ...(currentFilePath ? { filePath: currentFilePath } : {}),
        tab: activeTab === "diff" ? "diff" : "content",
        mdMode,
        scrollTop: Math.round(stageView.getScrollTop()),
        recentFiles,
    });
}
function renderPreviewSkeleton() {
    const wrap = el("div", "skel-body");
    const col = el("div", "skel-col");
    for (const w of [42, 78, 66, 54, 72])
        col.appendChild(Object.assign(el("span", "skel-line"), { style: `width:${w}%` }));
    wrap.appendChild(col);
    overlayStage.replaceChildren(wrap);
}
function broadcastActiveFile(source) {
    if (!host.session || !host.project)
        return;
    void ctx.broadcast(ACTIVE_FILE_TOPIC, {
        session: host.session,
        project: host.project,
        path: currentFilePath,
        ...(source ? { source } : {}),
    }).catch(() => { });
}
function renderEmpty() {
    currentLoaded = null;
    currentFilePath = null;
    currentCommitOid = null;
    activeTab = "content";
    crumbs.render("");
    syncToolbar();
    stageView.renderEmpty(recentFiles, (path) => {
        onUserInteract();
        void openFile(path, { preserveScroll: false, source: "user", tab: "content" });
    });
    broadcastActiveFile();
    host.pushViewNow();
}
function setTab(next) {
    if (activeTab === next || !currentFilePath)
        return;
    activeTab = next;
    if (next !== "commit-file")
        currentCommitOid = null;
    crumbs.render(currentFilePath, currentCommitOid);
    syncToolbar();
    renderCurrent(false, false);
    persistState();
    host.pushViewNow();
}
function setMdMode(next) {
    if (mdMode === next)
        return;
    mdMode = next;
    syncToolbar();
    renderCurrent(false, true);
    persistState();
    host.pushViewNow();
}
function toggleWordWrap() {
    settings = { ...settings, wordWrap: !settings.wordWrap };
    void ctx.settings.set?.("wordWrap", settings.wordWrap).catch(() => { });
    syncToolbar();
    renderCurrent(true, false);
}
function syncFollowButton() {
    const vm = followVisualMode(followState);
    followBtn.classList.toggle("is-on", vm === "on");
    followBtn.classList.toggle("is-paused", vm === "paused");
    followBtn.setAttribute("aria-pressed", vm === "on" ? "true" : vm === "paused" ? "mixed" : "false");
    const ic = icon(vm === "paused" ? "follow-paused" : "follow");
    if (vm === "paused") {
        followBtn.replaceChildren(ic, el("span", "follow-paused-tag", "已暂停"));
    }
    else {
        followBtn.replaceChildren(ic);
    }
    const label = vm === "on" ? "正在跟随副手打开的文件（点击关闭）"
        : vm === "paused" ? "跟随已暂停（手动浏览中，点击恢复跟随）"
            : "跟随已关闭（点击开启自动跟随副手）";
    followBtn.title = label;
    followBtn.setAttribute("aria-label", label);
}
function isCodeLikeLoaded() {
    const ok = currentLoaded?.status === "ok" ? currentLoaded : null;
    return ok?.previewer.id === "code" || ok?.previewer.id === "markdown";
}
function isRenderedMarkdownCapable() {
    const ok = currentLoaded?.status === "ok" ? currentLoaded : null;
    return ok?.previewer.id === "markdown" && !ok.data.plainFallback;
}
function syncToolbar() {
    const hasFile = host.mode === "ready" && Boolean(currentFilePath);
    const isMd = isRenderedMarkdownCapable();
    const isCodeLike = isCodeLikeLoaded();
    fileViewSeg.hidden = !hasFile;
    contentTabBtn.classList.toggle("is-active", activeTab === "content");
    contentTabBtn.setAttribute("aria-pressed", String(activeTab === "content"));
    diffTabBtn.classList.toggle("is-active", activeTab === "diff");
    diffTabBtn.setAttribute("aria-pressed", String(activeTab === "diff"));
    diffTabBtn.classList.toggle("has-changes", Boolean(currentFilePath && pickGitDiffForPath(gitStatus, currentFilePath)));
    const showMdSeg = hasFile && activeTab === "content" && isMd;
    mdSeg.hidden = !showMdSeg;
    mdRenderBtn.classList.toggle("is-active", mdMode === "rendered");
    mdRenderBtn.setAttribute("aria-pressed", String(mdMode === "rendered"));
    mdSourceBtn.classList.toggle("is-active", mdMode === "source");
    mdSourceBtn.setAttribute("aria-pressed", String(mdMode === "source"));
    const canWrap = hasFile && activeTab === "content" && isCodeLike && (!showMdSeg || mdMode === "source");
    wrapBtn.hidden = isNarrowBar || !canWrap;
    wrapBtn.classList.toggle("is-on", settings.wordWrap);
    wrapBtn.setAttribute("aria-pressed", String(settings.wordWrap));
    refreshBtn.hidden = isNarrowBar || !hasFile;
    moreBtn.hidden = !isNarrowBar || !hasFile;
}
function openMoreMenu() {
    const pop = el("div", "menu-popover");
    pop.setAttribute("role", "menu");
    const rect = moreBtn.getBoundingClientRect();
    pop.style.left = `${clampPopoverLeft(rect.right - 172, window.innerWidth, 172)}px`;
    pop.style.top = `${rect.bottom + 4}px`;
    const showMdSeg = isRenderedMarkdownCapable();
    const canWrap = activeTab === "content" && isCodeLikeLoaded() && (!showMdSeg || mdMode === "source");
    if (canWrap) {
        const wrapItem = document.createElement("button");
        wrapItem.type = "button";
        wrapItem.className = "menu-item";
        wrapItem.setAttribute("role", "menuitemcheckbox");
        wrapItem.setAttribute("aria-checked", String(settings.wordWrap));
        wrapItem.append(icon("wrap", "ic-xs"), el("span", "menu-item-label", "代码自动换行"));
        if (settings.wordWrap)
            wrapItem.appendChild(icon("check", "ic-xs menu-item-check"));
        wrapItem.addEventListener("click", () => { closeMoreMenu(); toggleWordWrap(); });
        pop.appendChild(wrapItem);
    }
    const refItem = document.createElement("button");
    refItem.type = "button";
    refItem.className = "menu-item";
    refItem.setAttribute("role", "menuitem");
    refItem.append(icon("refresh", "ic-xs"), el("span", "menu-item-label", "刷新当前文件"));
    refItem.addEventListener("click", () => {
        closeMoreMenu();
        if (currentFilePath)
            void openFile(currentFilePath, { preserveScroll: true, tab: activeTab });
        void host.requestGitStatus(0, 0);
    });
    pop.appendChild(refItem);
    document.body.appendChild(pop);
    morePopover = pop;
}
function closeMoreMenu(immediate = false) {
    if (!morePopover)
        return;
    const pop = morePopover;
    morePopover = null;
    if (immediate)
        pop.remove();
    else
        dismissPopover(pop);
}
function renderCurrent(preserveScroll, animateSwap, overrideScrollTop) {
    if (!currentFilePath) {
        renderEmpty();
        return;
    }
    if (activeTab === "commit-file" && currentCommitOid) {
        stageView.renderCommitFileUnsupported(currentCommitOid, currentFilePath, () => setTab("content"));
        return;
    }
    if (activeTab === "diff") {
        void stageView.renderGitDiff(ctx, host.project, currentFilePath, gitStatus, previewAbort?.signal);
        return;
    }
    stageView.renderContent(currentLoaded, {
        mode: mdMode,
        wordWrap: settings.wordWrap,
        preserveScroll,
        savedScrollTop: overrideScrollTop ?? (preserveScroll ? stageView.getScrollTop() : 0),
        animateSwap,
    });
}
async function openFile(rawPath, opts) {
    const relPath = normalizeRelPath(rawPath);
    if (!host.project || !relPath)
        return false;
    const token = ++previewToken;
    previewAbort?.abort();
    const ctrl = (previewAbort = new AbortController());
    const loaded = await loadPreview({
        ctx,
        projectId: host.project,
        path: relPath,
        bustImageCache: opts.preserveScroll,
        signal: ctrl.signal,
    });
    if (ctrl.signal.aborted || token !== previewToken || loaded.status === "aborted")
        return false;
    if (loaded.status === "unauthorized") {
        host.showUnauthorized();
        return false;
    }
    currentLoaded = loaded;
    currentFilePath = relPath;
    currentCommitOid = null;
    activeTab = opts.tab ?? (opts.preserveScroll ? activeTab : "content");
    if (!opts.preserveScroll && isMarkdownFile(relPath)) {
        mdMode = opts.line ? "source" : "rendered";
    }
    if (loaded.status === "ok") {
        recentFiles = pushRecentFile(recentFiles, relPath);
    }
    crumbs.render(relPath, currentCommitOid);
    syncToolbar();
    renderCurrent(opts.preserveScroll, opts.source !== "follow", opts.savedScrollTop);
    if (loaded.status === "ok" && opts.line && activeTab === "content") {
        stageView.scrollToLine(opts.line);
    }
    broadcastActiveFile(opts.source);
    persistState();
    host.pushViewNow();
    return loaded.status === "ok";
}
async function handleInvalidation(projectId, notice) {
    if (projectId !== host.project || host.mode !== "ready")
        return;
    if (notice.git?.worktree || notice.git?.shared || notice.resyncRequired) {
        void host.requestGitStatus(140);
    }
    if (!currentFilePath)
        return;
    const clean = normalizeRelPath(currentFilePath);
    const hit = notice.resyncRequired || notice.dirsOnly || notice.invalidatedFiles.some((f) => normalizeRelPath(f) === clean);
    if (hit)
        await openFile(clean, { preserveScroll: true, tab: activeTab });
}
// 响应文件树启动时的同步询问，立即回播当前打开文件
const offQuery = ctx.onMessage(ACTIVE_FILE_QUERY_TOPIC, (raw) => {
    if (!raw || typeof raw !== "object" || !host.session)
        return;
    const o = raw;
    if (o.session === host.session && o.project === host.project && currentFilePath) {
        broadcastActiveFile();
    }
});
const onDocClick = (ev) => {
    if (morePopover && !morePopover.contains(ev.target) && ev.target !== moreBtn)
        closeMoreMenu();
};
const onKeyDown = (ev) => {
    if (ev.key === "Escape") {
        crumbs.close();
        closeMoreMenu();
    }
};
document.addEventListener("click", onDocClick);
document.addEventListener("keydown", onKeyDown);
const stopSize = observeSize(app, ctx, ({ width, height }) => {
    const narrow = width < NARROW_BAR_WIDTH;
    if (narrow !== isNarrowBar) {
        isNarrowBar = narrow;
        crumbs.setCompact(narrow);
        closeMoreMenu(true);
        syncToolbar();
    }
    app.classList.toggle("is-short", height < 220);
    app.classList.toggle("is-ultra-short", height < 170);
});
ctx.settings.onChange((values) => {
    const prevWrap = settings.wordWrap;
    settings = readSettings(values);
    syncToolbar();
    if (prevWrap !== settings.wordWrap && currentFilePath)
        renderCurrent(true, false);
});
ctx.onDispose?.(() => {
    previewAbort?.abort();
    offQuery();
    stopSize();
    stateBucket.dispose();
    crumbs.dispose();
    stageView.dispose();
    closeMoreMenu(true);
    document.removeEventListener("click", onDocClick);
    document.removeEventListener("keydown", onKeyDown);
    host.dispose();
});
topActions.append(fileViewSeg, mdSeg, followBtn, wrapBtn, refreshBtn, moreBtn);
topbar.append(crumbs.rootEl, topActions);
app.append(topbar, stageView.rootEl, overlayStage);
document.body.replaceChildren(app);
crumbs.setCompact(isNarrowBar);
syncFollowButton();
syncToolbar();
globalThis.__WORKSPACE_METRICS__ = () => {
    const pm = stageView.getMetrics();
    return {
        view: "preview",
        previewTotalLines: pm.totalLines,
        previewMountedLines: pm.mountedLines,
        followMode: followVisualMode(followState),
    };
};
await host.start(async () => {
    const [followRaw, saved] = await Promise.all([
        ctx.data.read(FOLLOW_ENABLED_KEY).catch(() => true),
        stateBucket.load(),
    ]);
    followState = { enabled: readFollowEnabled(followRaw), paused: false };
    restoredState = saved;
    recentFiles = saved?.recentFiles ?? [];
    syncFollowButton();
});
