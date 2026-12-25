/**
 * 预览会话视图入口（preview.html）：
 * - 接收对话/树/Git 经 ctx.open 送来的 file 与 gitDiff（含工作区 Diff 与提交内 Diff）目标；
 * - 顶栏：面包屑（含提交号胶囊与一键「回当前」按钮）+ 「内容 / 改动」、Markdown「渲染 / 源码」、跟随、自动换行/刷新；
 * - 切文件时向同对话广播 active-file，并按「对话 + 视图」在 ctx.data 记住状态（LRU 50）。
 */
import { isValidCommitOid } from "../core/branch-history.js";
import { clampPopoverLeft } from "../core/files-state.js";
import { baseName, formatApiError, normalizeRelPath, shortOid } from "../core/format.js";
import { classifyGitStatus } from "../core/git-status.js";
import { isMarkdownFile } from "../core/markdown.js";
import { FOLLOW_ENABLED_KEY, followVisualMode, pauseFollowOnInteraction, pickGitDiffForPath, readFollowEnabled, shouldAcceptOpen, toggleFollowState, } from "../core/open-follow.js";
import { ACTIVE_FILE_QUERY_TOPIC, ACTIVE_FILE_TOPIC, parsePreviewSessionState, PREVIEW_VIEW_STATE_KEY, pushRecentFile, REVEAL_DIR_TOPIC, } from "../core/session-state.js";
import { readSettings } from "../core/settings.js";
import { connect } from "../sdk/deskmate.js";
import { createWorkspace } from "../sdk/workspace.js";
import { el, icon, iconButton } from "./icons.js";
import { buildStateView, currentSelectionText, dismissPopover, observeSize, PersistedBucket, SessionViewHost } from "./page-runtime.js";
import { PreviewBreadcrumbs } from "./preview-crumbs.js";
import { disposeLoadedPreview, loadPreview, PreviewStageView } from "./preview-stage.js";
const NARROW_BAR_WIDTH = 420;
const ctx = await connect();
const api = createWorkspace(ctx);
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
const overlayStage = Object.assign(el("div", "overlay-stage"), { hidden: true });
const makeSeg = (label, ...btns) => {
    const g = Object.assign(el("div", "seg-pill"), { hidden: true });
    g.setAttribute("role", "group");
    g.setAttribute("aria-label", label);
    g.append(...btns);
    return g;
};
const setBtnActive = (btn, active) => {
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
};
const backToWorking = () => {
    if (!currentFilePath)
        return;
    onUserInteract();
    void openFile(currentFilePath, { preserveScroll: false, tab: "content", source: "user" });
};
const reopenCurrent = async (preserveScroll) => {
    if (!currentFilePath)
        return;
    if (activeTab === "commit-file" && currentCommitOid)
        await openCommitDiff(currentFilePath, currentCommitOid);
    // 保留滚动位置时不带页签：读文件这一会儿主人切了页签的话，读完不能把他切回去
    else
        await openFile(currentFilePath, { preserveScroll, ...(preserveScroll ? {} : { tab: activeTab }) });
};
const backWorkingBtn = Object.assign(el("button", "back-working-btn"), { type: "button", hidden: true });
backWorkingBtn.append(icon("corner-up-left", "ic-xs"), el("span", "", "回当前"));
backWorkingBtn.addEventListener("click", backToWorking);
const contentTabBtn = iconButton("file-code", "查看文件内容", () => setTab("content"), "seg-pill-btn");
const diffTabBtn = iconButton("git-diff", "查看此文件对 HEAD 的改动", () => setTab("diff"), "seg-pill-btn");
const fileViewSeg = makeSeg("预览模式切换", contentTabBtn, diffTabBtn);
fileViewSeg.classList.add("file-view-seg");
const mdRenderBtn = iconButton("book-open", "Markdown 渲染预览", () => setMdMode("rendered"), "seg-pill-btn");
const mdSourceBtn = iconButton("code", "查看 Markdown 源码", () => setMdMode("source"), "seg-pill-btn");
const mdSeg = makeSeg("Markdown 视图模式", mdRenderBtn, mdSourceBtn);
const followBtn = Object.assign(el("button", "ibtn follow-btn"), { type: "button" });
followBtn.addEventListener("click", () => {
    const { next, persistEnabled } = toggleFollowState(followState);
    followState = next;
    if (persistEnabled !== null)
        void ctx.data.write(FOLLOW_ENABLED_KEY, persistEnabled).catch(() => { });
    syncFollowButton();
});
const wrapBtn = iconButton("wrap", "切换代码自动换行", () => toggleWordWrap());
const refreshCurrent = () => {
    if (!currentFilePath)
        return;
    void reopenCurrent(true);
    void host.requestGitStatus(0, 0);
};
const refreshBtn = iconButton("refresh", "刷新当前文件与改动", refreshCurrent);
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
        if (host.session)
            void ctx.broadcast(REVEAL_DIR_TOPIC, { session: host.session, project: host.project, path: dirPath }).catch(() => { });
    },
    onLocateFile: (filePath) => {
        if (host.session)
            void ctx.broadcast(ACTIVE_FILE_TOPIC, { session: host.session, project: host.project, path: filePath, source: "user" }).catch(() => { });
    },
});
const stageView = new PreviewStageView({
    resolveImageUrl: (relPath) => (host.project ? api.workspace.contentUrl(host.project, relPath) : Promise.reject(new Error("项目未打开"))),
    onOpenInternalFile: (relPath, line) => {
        onUserInteract();
        // 预览里 Markdown 链接指向文件夹：和对话里点的一样交给文件树展开（找茬「打开」#2）
        void openFile(relPath, { preserveScroll: false, ...(line ? { line } : {}), source: "user", folderToTree: !line });
    },
    onScrollSettle: () => { host.scheduleView(150); persistState(); },
    onUserInteract,
    onRetry: () => void reopenCurrent(true),
    // 这两项动的是跑服务那台电脑的桌面：只在 macOS 客户端里给（旧宿主没有 inClient，宁可不给）
    systemOpen: {
        available: () => ctx.inClient?.() === true && Boolean(host.project),
        openDefault: (relPath) => {
            void api.workspace.openDefault(host.project, relPath).then((res) => {
                if (res.revealed)
                    stageView.notify(`${baseName(relPath)} 打开就会运行，没有直接打开，已在访达中选中。`);
            }).catch(() => stageView.notify(`没能打开 ${baseName(relPath)}。`));
        },
        reveal: (relPath) => {
            void api.workspace.reveal(host.project, relPath).catch(() => stageView.notify(`没能在访达中显示 ${baseName(relPath)}。`));
        },
    },
});
const host = new SessionViewHost({
    ctx,
    viewId: "preview",
    overlayEl: overlayStage,
    emptyIcon: "code",
    acceptsTarget: (t) => t.kind === "file" || t.kind === "gitDiff",
    canAcceptEvent: (ev) => shouldAcceptOpen(ev, followState),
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
        try {
            const [root] = await api.workspace.stat(projectId, ["."]);
            if (root && "missing" in root)
                throw new Error("err.workspace.notFound");
        }
        catch (error) {
            if (host.isStale(token))
                return "other";
            host.setMode("error");
            overlayStage.replaceChildren(buildStateView({
                iconName: "alert", title: "无法打开项目",
                desc: formatApiError(error, "请确认项目仍存在。"),
                extra: [iconButton("refresh", "重试打开项目", () => void host.reload(false))],
            }));
            return "other";
        }
        if (host.isStale(token))
            return "other";
        void host.requestGitStatus(130);
        return "ready";
    },
    onDefaultAfterLoad: async (_projectId, keepSelection) => {
        if (keepSelection && currentFilePath) {
            await reopenCurrent(true);
            return;
        }
        if (restoredState?.filePath) {
            const savedPath = restoredState.filePath;
            const saved = restoredState;
            restoredState = undefined;
            mdMode = saved.mdMode;
            if (saved.tab === "commit-file" && saved.commitOid) {
                await openCommitDiff(savedPath, saved.commitOid);
            }
            else {
                await openFile(savedPath, {
                    preserveScroll: true, savedScrollTop: saved.scrollTop,
                    tab: saved.tab === "diff" ? "diff" : "content",
                });
            }
            return;
        }
        renderEmpty();
    },
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "file") {
            // 交来的「文件」其实是文件夹（agent 给的路径、老宿主）：转给文件树展开，不在预览里报「不是普通文件」
            await openFile(ev.target.path, {
                preserveScroll: false, ...(ev.target.line ? { line: ev.target.line } : {}), source: ev.source, tab: "content",
                folderToTree: ev.source !== "follow",
            });
        }
        else if (ev.target.kind === "gitDiff") {
            if (ev.target.commit) {
                await openCommitDiff(ev.target.path, ev.target.commit, ev.source);
            }
            else {
                await host.requestGitStatus(0, 200);
                await openFile(ev.target.path, { preserveScroll: false, source: ev.source, tab: "diff" });
            }
        }
    },
    onInvalidation: (projectId, notice) => void handleInvalidation(projectId, notice),
    // 盯开着的文件：改了就重读（历史提交里的文件不会变）
    watchInterest: () => ({ files: currentFilePath && activeTab !== "commit-file" ? [currentFilePath] : [] }),
    onGitStatus: (raw) => {
        gitStatus = classifyGitStatus(raw);
        syncToolbar();
        if (activeTab === "diff" && currentFilePath && host.mode === "ready") {
            void stageView.renderGitDiff(api, host.project, currentFilePath, gitStatus, previewAbort?.signal);
        }
    },
    readView: () => {
        if (host.mode !== "ready")
            return null;
        const lines = stageView.getVisibleLines();
        const selection = currentSelectionText();
        return {
            ...(currentFilePath ? { path: currentFilePath } : {}),
            ...(activeTab === "commit-file" && currentCommitOid ? { commitOid: currentCommitOid } : {}),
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
        tab: activeTab,
        ...(activeTab === "commit-file" && currentCommitOid ? { commitOid: currentCommitOid } : {}),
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
        session: host.session, project: host.project, path: currentFilePath, ...(source ? { source } : {}),
    }).catch(() => { });
}
function renderEmpty() {
    disposeLoadedPreview(currentLoaded);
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
    if (activeTab === "commit-file" && next !== "commit-file" && !currentLoaded) {
        void openFile(currentFilePath, { preserveScroll: false, tab: next, source: "user" });
        return;
    }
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
    if (vm === "paused")
        followBtn.replaceChildren(ic, el("span", "follow-paused-tag", "已暂停"));
    else
        followBtn.replaceChildren(ic);
    const label = vm === "on" ? "正在跟随副手打开的文件（点击关闭）"
        : vm === "paused" ? "跟随已暂停（手动浏览中，点击恢复跟随）" : "跟随已关闭（点击开启自动跟随副手）";
    followBtn.title = label;
    followBtn.setAttribute("aria-label", label);
}
const isCodeLikeLoaded = () => {
    const ok = currentLoaded?.status === "ok" ? currentLoaded : null;
    return ok?.previewer.id === "code" || ok?.previewer.id === "markdown";
};
const isRenderedMarkdownCapable = () => {
    const ok = currentLoaded?.status === "ok" ? currentLoaded : null;
    return ok?.previewer.id === "markdown" && !ok.data.plainFallback;
};
const canToggleWordWrap = () => activeTab === "content" && isCodeLikeLoaded() && (!isRenderedMarkdownCapable() || mdMode === "source");
function syncToolbar() {
    const hasFile = host.mode === "ready" && Boolean(currentFilePath);
    const isCommitMode = hasFile && activeTab === "commit-file" && Boolean(currentCommitOid);
    const isMd = isRenderedMarkdownCapable();
    backWorkingBtn.hidden = !isCommitMode;
    if (isCommitMode && currentFilePath && currentCommitOid) {
        backWorkingBtn.title = `回到 ${currentFilePath} 现在的样子（退出提交 ${shortOid(currentCommitOid)} 对比）`;
    }
    fileViewSeg.hidden = !hasFile || (isNarrowBar && isCommitMode);
    setBtnActive(contentTabBtn, activeTab === "content");
    setBtnActive(diffTabBtn, activeTab === "diff");
    diffTabBtn.classList.toggle("has-changes", Boolean(currentFilePath && pickGitDiffForPath(gitStatus, currentFilePath)));
    const showMdSeg = hasFile && activeTab === "content" && isMd;
    mdSeg.hidden = !showMdSeg;
    setBtnActive(mdRenderBtn, mdMode === "rendered");
    setBtnActive(mdSourceBtn, mdMode === "source");
    wrapBtn.hidden = isNarrowBar || !hasFile || !canToggleWordWrap();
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
    if (canToggleWordWrap()) {
        const wrapItem = Object.assign(el("button", "menu-item"), { type: "button" });
        wrapItem.setAttribute("role", "menuitemcheckbox");
        wrapItem.setAttribute("aria-checked", String(settings.wordWrap));
        wrapItem.append(icon("wrap", "ic-xs"), el("span", "menu-item-label", "代码自动换行"));
        if (settings.wordWrap)
            wrapItem.appendChild(icon("check", "ic-xs menu-item-check"));
        wrapItem.addEventListener("click", () => { closeMoreMenu(); toggleWordWrap(); });
        pop.appendChild(wrapItem);
    }
    const refItem = Object.assign(el("button", "menu-item"), { type: "button" });
    refItem.setAttribute("role", "menuitem");
    refItem.append(icon("refresh", "ic-xs"), el("span", "menu-item-label", "刷新当前文件"));
    refItem.addEventListener("click", () => { closeMoreMenu(); refreshCurrent(); });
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
        if (!isValidCommitOid(currentCommitOid)) {
            stageView.renderInvalidCommit(currentCommitOid, currentFilePath, backToWorking);
        }
        else {
            void stageView.renderCommitDiff(api, host.project, currentFilePath, currentCommitOid, backToWorking, previewAbort?.signal);
        }
        return;
    }
    if (activeTab === "diff") {
        void stageView.renderGitDiff(api, host.project, currentFilePath, gitStatus, previewAbort?.signal);
        return;
    }
    stageView.renderContent(currentLoaded, {
        mode: mdMode, wordWrap: settings.wordWrap, preserveScroll,
        savedScrollTop: overrideScrollTop ?? (preserveScroll ? stageView.getScrollTop() : 0), animateSwap,
    });
}
async function openCommitDiff(rawPath, rawCommit, source) {
    const relPath = normalizeRelPath(rawPath);
    const commitOid = rawCommit.trim().toLowerCase();
    if (!host.project || !relPath || !commitOid)
        return;
    previewToken++;
    previewAbort?.abort();
    previewAbort = new AbortController();
    stageView.setLoading(false);
    disposeLoadedPreview(currentLoaded);
    currentLoaded = null;
    currentFilePath = relPath;
    currentCommitOid = commitOid;
    activeTab = "commit-file";
    crumbs.render(relPath, commitOid);
    syncToolbar();
    renderCurrent(false, source !== "follow");
    broadcastActiveFile(source);
    persistState();
    host.pushViewNow();
}
/** 读文件超过这么久还没回来，才在舞台顶上走进度条（快的时候不闪一下） */
const LOADING_HINT_DELAY_MS = 150;
async function openFile(rawPath, opts) {
    const relPath = normalizeRelPath(rawPath);
    if (!host.project || !relPath)
        return false;
    const token = ++previewToken;
    previewAbort?.abort();
    const ctrl = (previewAbort = new AbortController());
    // 几 MB 的文件、插件进程刚退掉之后的第一次点击要等半秒到几秒：给个「正在读」的样子，免得像没点上
    const hint = setTimeout(() => stageView.setLoading(true), LOADING_HINT_DELAY_MS);
    let loaded;
    try {
        loaded = await loadPreview({ workspace: api.workspace, projectId: host.project, path: relPath, signal: ctrl.signal });
    }
    finally {
        clearTimeout(hint);
        if (token === previewToken)
            stageView.setLoading(false);
    }
    if (ctrl.signal.aborted || token !== previewToken || loaded.status === "aborted") {
        disposeLoadedPreview(loaded);
        return false;
    }
    if (opts.folderToTree && loaded.status === "info" && loaded.data.reason === "not-file") {
        void host.openInSession({ kind: "folder", project: host.project, path: relPath }).then((ok) => {
            if (!ok)
                stageView.notify(`${relPath} 是个文件夹，没能在文件树里打开它。`);
        });
        return false;
    }
    disposeLoadedPreview(currentLoaded);
    currentLoaded = loaded;
    currentFilePath = relPath;
    currentCommitOid = null;
    activeTab = opts.tab ?? (opts.preserveScroll ? activeTab : "content");
    if (!opts.preserveScroll && isMarkdownFile(relPath))
        mdMode = opts.line ? "source" : "rendered";
    if (loaded.status === "ok")
        recentFiles = pushRecentFile(recentFiles, relPath);
    crumbs.render(relPath, null);
    syncToolbar();
    renderCurrent(opts.preserveScroll, opts.source !== "follow", opts.savedScrollTop);
    if (loaded.status === "ok" && opts.line && activeTab === "content")
        stageView.scrollToLine(opts.line);
    broadcastActiveFile(opts.source);
    persistState();
    host.pushViewNow();
    return loaded.status === "ok";
}
async function handleInvalidation(projectId, notice) {
    if (projectId !== host.project || host.mode !== "ready")
        return;
    if (notice.git?.worktree || notice.git?.shared || notice.resyncRequired)
        void host.requestGitStatus(140);
    if (!currentFilePath || activeTab === "commit-file")
        return;
    const clean = normalizeRelPath(currentFilePath);
    if (notice.resyncRequired || notice.invalidatedFiles.some((f) => normalizeRelPath(f) === clean)) {
        // 不带页签：读文件这一会儿主人切了页签的话，读完不能把他切回去
        await openFile(clean, { preserveScroll: true });
    }
}
const offQuery = ctx.onMessage(ACTIVE_FILE_QUERY_TOPIC, (raw) => {
    if (!raw || typeof raw !== "object" || !host.session)
        return;
    const o = raw;
    if (o.session === host.session && o.project === host.project && currentFilePath)
        broadcastActiveFile();
});
const onDocClick = (ev) => {
    if (morePopover && !morePopover.contains(ev.target) && ev.target !== moreBtn)
        closeMoreMenu();
};
const onKeyDown = (ev) => { if (ev.key === "Escape") {
    crumbs.close();
    closeMoreMenu();
} };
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
const offSettings = ctx.settings.onChange((values) => {
    const prevWrap = settings.wordWrap;
    settings = readSettings(values);
    syncToolbar();
    if (prevWrap !== settings.wordWrap && currentFilePath)
        renderCurrent(true, false);
});
window.addEventListener("pagehide", (event) => {
    if (event.persisted)
        return;
    previewAbort?.abort();
    disposeLoadedPreview(currentLoaded);
    offQuery();
    offSettings();
    stopSize();
    stateBucket.dispose();
    crumbs.dispose();
    stageView.dispose();
    closeMoreMenu(true);
    document.removeEventListener("click", onDocClick);
    document.removeEventListener("keydown", onKeyDown);
    host.dispose();
});
topActions.append(backWorkingBtn, fileViewSeg, mdSeg, followBtn, wrapBtn, refreshBtn, moreBtn);
topbar.append(crumbs.rootEl, topActions);
app.append(topbar, stageView.rootEl, overlayStage);
document.body.replaceChildren(app);
crumbs.setCompact(isNarrowBar);
syncFollowButton();
syncToolbar();
globalThis.__WORKSPACE_METRICS__ = () => {
    const pm = stageView.getMetrics();
    return {
        view: "preview", previewTotalLines: pm.totalLines, previewMountedLines: pm.mountedLines,
        followMode: followVisualMode(followState), activeTab, commitOid: currentCommitOid,
    };
};
await host.start(async () => {
    const [followRaw, saved] = await Promise.all([ctx.data.read(FOLLOW_ENABLED_KEY).catch(() => true), stateBucket.load()]);
    followState = { enabled: readFollowEnabled(followRaw), paused: false };
    restoredState = saved;
    recentFiles = saved?.recentFiles ?? [];
    syncFollowButton();
});
