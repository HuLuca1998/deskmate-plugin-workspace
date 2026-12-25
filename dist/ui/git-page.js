/**
 * Git 会话视图入口（git.html，照 GoLand 分支管理重构）：
 * - ≥860px 五块全展：最左竖排工具列 | 分支树 | 表格式提交日志 | 右上变更文件树 + 右下提交说明（分隔缝均可拖，宽度按项目记忆）；
 * - 640–859px 两栏 + 右侧滑入详情；<640px 窄屏「日志 | 分支」两段切换；
 * - 支持 ⌘/Shift/⌘A/Esc 多选、分支右键与键盘菜单、更新/推送写操作与非阻塞反馈；
 */
import { historyTargetFromRef, historyTargetFromWorktree, resolveViewingRowId, } from "../core/branch-history.js";
import { resolveCommitBranchClick } from "../core/commit-detail.js";
import { formatApiError, formatCount } from "../core/format.js";
import { defaultGitLayout, GIT_LAYOUT_STATE_KEY, parseGitLayoutState, } from "../core/git-layout.js";
import { GitRefreshCoalescer, planGitInvalidation } from "../core/git-view.js";
import { findCommitByOid } from "../core/open-follow.js";
import { GIT_REF_EXPANDED_KEY, GIT_VIEW_STATE_KEY, parseGitSessionState, parseRefExpandedList, } from "../core/session-state.js";
import { connect, isNotGitRepoError, } from "../sdk/deskmate.js";
import { createWorkspace } from "../sdk/workspace.js";
import { GitCommitListView } from "./git-commit-list.js";
import { GitContextMenu } from "./git-context-menu.js";
import { GitDataStore, LOG_PAGE_SIZE } from "./git-data-store.js";
import { GitInspectorView } from "./git-inspector.js";
import { applyGitPaneSizes, buildGitErrorView, buildGitSkeleton, buildNotRepoView, createHorizontalSplitter, createNarrowBar, dispatchRefMenuAction, registerGitDebugHooks, showRefTreeContextMenu, } from "./git-page-helpers.js";
import { confirmPush } from "./git-push-dialog.js";
import { GitRefTreeView } from "./git-ref-tree.js";
import { GitStatusBar, GitToolRail } from "./git-toolbar.js";
import { el } from "./icons.js";
import { currentSelectionText, observeSize, PersistedBucket, SessionViewHost } from "./page-runtime.js";
const WIDE_BREAKPOINT = 860;
const MEDIUM_BREAKPOINT = 640;
const ctx = await connect();
const { git } = createWorkspace(ctx);
let layoutMode = window.innerWidth >= WIDE_BREAKPOINT ? "wide" : window.innerWidth >= MEDIUM_BREAKPOINT ? "medium" : "narrow";
let viewportWidth = window.innerWidth;
let narrowTab = "log";
let layoutState = defaultGitLayout();
let uncommittedActive = false;
let selectedDiff = null;
let selectedCommits = [];
let selectedStash = null;
let selectedCommitFilePath = null;
let inspectorOverlayOpen = false;
/** 右栏要显示的一句说明（找不到那次提交、工作树没有历史）。记在这里：不然下一次重画（一次 git status 广播）就把它冲掉了 */
let inspectorNotice = null;
let openCommitSeq = 0;
let restoredSession;
const app = el("div", "app-shell git-shell");
const stage = el("main", "git-stage");
const overlayStage = Object.assign(el("div", "overlay-stage"), { hidden: true });
// —— 窄屏顶栏（仅 < 640px 显示：日志 | 分支 + 刷新） ——
const { bar: narrowBar, logTab: nTabLog, refsTab: nTabRefs, syncWrite: syncNarrowWrite } = createNarrowBar({
    onSelectLog: () => { narrowTab = "log"; syncLayout(); persistSession(); },
    onSelectRefs: () => { narrowTab = "refs"; syncLayout(); persistSession(); },
    onUpdate: () => { const targets = resolveUpdateTargets(); if (targets.length)
        void runUpdate(targets); },
    onPush: () => { const target = resolvePushTarget(); if (target)
        void runPush(target); },
    onRefresh: () => void host.reload(true),
});
// —— 最左竖排工具列 & 底部状态反馈条 & 右键菜单 ——
const statusBar = new GitStatusBar();
const contextMenu = new GitContextMenu();
const toolRail = new GitToolRail({
    onToggleRefs: () => { layoutState = { ...layoutState, refsCollapsed: !layoutState.refsCollapsed }; applyPaneSizes(); syncToolbar(); saveLayout(); },
    onUpdate: () => { const targets = resolveUpdateTargets(); if (targets.length)
        void runUpdate(targets); },
    onPush: () => { const target = resolvePushTarget(); if (target)
        void runPush(target); },
    onLocateCurrent: () => {
        if (layoutState.refsCollapsed) {
            layoutState = { ...layoutState, refsCollapsed: false };
            applyPaneSizes();
            saveLayout();
        }
        if (layoutMode === "narrow") {
            narrowTab = "refs";
            syncLayout();
        }
        refTreeView.locateCurrent();
        syncToolbar();
    },
    onExpandAll: () => refTreeView.expandAll(),
    onCollapseAll: () => refTreeView.collapseAll(),
    onRefresh: () => void host.reload(true),
});
// —— 分支树 ——
const refsCol = el("section", "git-col git-col-refs");
refsCol.setAttribute("aria-label", "分支、工作树与 Stash");
const refTreeView = new GitRefTreeView({
    onExpandedChange: (ids) => refExpandedBucket.save(ids),
    onScrollChange: () => persistSession(),
    onSelectHead: () => void switchHistoryTarget(null),
    onSelectBranch: (ref) => { void switchHistoryTarget(historyTargetFromRef(ref)); },
    onSelectWorktree: (wt) => {
        const t = historyTargetFromWorktree(wt);
        if (t !== "unavailable") {
            void switchHistoryTarget(t);
            return;
        }
        selectedStash = null;
        selectedCommits = [];
        uncommittedActive = false;
        if (layoutMode !== "wide")
            inspectorOverlayOpen = true;
        inspectorNotice = {
            title: `工作树 ${wt.name} 暂无可查看的历史`,
            desc: wt.bare ? "这是一个裸仓库工作树，没有关联检出分支或 HEAD 提交。" : "该工作树没有关联分支或有效提交号。",
        };
        renderInspector();
        syncLayout();
    },
    onSelectStash: (stash) => { selectStash(stash); },
    onSelectionChange: () => syncToolbar(),
    onContextMenu: (ev) => openRefContextMenu(ev),
});
refsCol.appendChild(refTreeView.rootEl);
// —— 中栏：GoLand 表格式提交日志 ——
const midCol = el("section", "git-col git-col-mid");
midCol.setAttribute("aria-label", "Git 提交历史与未提交改动");
const commitListView = new GitCommitListView({
    onSelectUncommitted: () => {
        inspectorNotice = null;
        selectedStash = null;
        selectedCommits = [];
        uncommittedActive = true;
        store.cancelCommitLoads();
        if (layoutMode !== "wide")
            inspectorOverlayOpen = true;
        renderInspector();
        syncLayout();
        persistSession();
        host.pushViewNow();
    },
    onSelectCommits: (picked, openOverlay) => {
        inspectorNotice = null;
        selectedStash = null;
        uncommittedActive = false;
        selectedCommits = picked;
        selectedCommitFilePath = null;
        if (openOverlay && picked.length > 0 && layoutMode !== "wide")
            inspectorOverlayOpen = true;
        if (picked.length === 1)
            loadSingleCommitData(picked[0].oid);
        else
            store.cancelCommitLoads();
        renderRefTree(true);
        renderInspector();
        syncLayout();
        persistSession();
        host.pushViewNow();
    },
    onLoadMore: () => void store.loadMoreCommits(() => renderAll(true)),
    onRetry: () => void host.reload(true),
    onReturnCurrent: () => void switchHistoryTarget(null),
    onScroll: () => persistSession(),
});
midCol.appendChild(commitListView.rootEl);
// —— 右栏：右上文件目录树 + 右下提交说明 ——
const inspectorView = new GitInspectorView({
    onCloseOverlay: () => { inspectorOverlayOpen = false; syncLayout(); },
    onJumpCommit: (oid) => void openCommitByOid(oid),
    onSelectBranch: (name) => void jumpToCommitBranch(name),
    onOpenCommitFile: (oid, file) => {
        if (!host.project)
            return;
        selectedCommitFilePath = file.path;
        void host.openInSession({ kind: "gitDiff", project: host.project, path: file.path, commit: oid }).then(reportOpen);
    },
    onRetryCommitFiles: (oid) => loadDetailFiles(oid, true),
    onRetryCommitDetail: (oid) => loadDetailMeta(oid, true),
    onSelectChangeDiff: (target) => {
        selectedDiff = target;
        inspectorView.setSelectedChangeDiff(target);
        void host.openInSession({ kind: "gitDiff", project: host.project, path: target.path }).then(reportOpen);
        host.pushViewNow();
    },
    onChangesScroll: () => persistSession(),
    onSplitChange: (ratio) => { layoutState = { ...layoutState, detailSplit: ratio }; saveLayout(); },
    onToggleDetailCollapsed: (collapsed) => { layoutState = { ...layoutState, detailCollapsed: collapsed }; saveLayout(); },
});
// —— 左右可拖拽分隔缝 ——
const splitterBase = {
    getLayout: () => layoutState,
    setLayout: (next) => { layoutState = next; },
    onApply: () => applyPaneSizes(),
    onCommit: () => saveLayout(),
};
const leftSplitter = createHorizontalSplitter({ side: "left", title: "拖动调整分支栏宽度", ...splitterBase });
const rightSplitter = createHorizontalSplitter({ side: "right", title: "拖动调整右侧详情栏宽度", ...splitterBase });
const colsEl = el("div", "git-cols");
colsEl.append(toolRail.rootEl, refsCol, leftSplitter, midCol, rightSplitter, inspectorView.rootEl);
stage.append(narrowBar, colsEl, statusBar.rootEl);
app.append(stage, overlayStage);
document.body.replaceChildren(app);
/** 宿主没接「打开」（预览视图不在、被拒了）：在状态条里说一句，不然点了文件什么都不发生 */
const reportOpen = (ok) => { if (!ok)
    statusBar.showFeedback({ tone: "warn", text: "没能在预览视图里打开这个文件的改动" }); };
const showGitError = (title, err) => {
    host.setMode("error");
    overlayStage.replaceChildren(buildGitErrorView(title, formatApiError(err, "请稍后重试。"), () => void host.reload(false)));
};
const host = new SessionViewHost({
    ctx, viewId: "git", overlayEl: overlayStage, emptyIcon: "git-branch",
    acceptsTarget: (t) => t.kind === "commit",
    onModeChange: (m) => {
        const ok = m === "ready";
        stage.hidden = !ok;
        overlayStage.hidden = ok;
        if (m === "loading")
            overlayStage.replaceChildren(buildGitSkeleton());
    },
    loadView: async (projectId, keepSelection, token) => {
        if (!keepSelection) {
            selectedDiff = null;
            selectedCommits = [];
            selectedStash = null;
            selectedCommitFilePath = null;
            uncommittedActive = false;
            inspectorOverlayOpen = false;
            inspectorNotice = null;
            refTreeView.clearSelection();
            store.resetForReload();
        }
        try {
            store.repoInfo = await git.repo(projectId);
            if (host.isStale(token))
                return "other";
        }
        catch (err) {
            if (host.isStale(token))
                return "other";
            host.stopWatch();
            if (isNotGitRepoError(err)) {
                host.setMode("not-repo");
                overlayStage.replaceChildren(buildNotRepoView());
            }
            else
                showGitError("读取 Git 信息失败", err);
            return "other";
        }
        try {
            const keepCount = keepSelection ? Math.max(LOG_PAGE_SIZE, store.commits.length) : LOG_PAGE_SIZE;
            const savedTarget = !keepSelection && restoredSession?.viewingRef ? restoredSession : undefined;
            const [okWt] = await Promise.all([
                store.fetchWorktreeState(projectId, (st) => host.shareGitStatus(st)),
                store.fetchSharedState(projectId, keepCount, savedTarget),
            ]);
            if (!okWt || host.isStale(token))
                return "other";
        }
        catch (err) {
            if (host.isStale(token))
                return "other";
            showGitError("读取 Git 状态失败", err);
            return "other";
        }
        if (!keepSelection)
            pickInitialSelection();
        renderAll(keepSelection);
        return "ready";
    },
    onDefaultAfterLoad: async (_pid, keepSelection) => {
        if (keepSelection || !restoredSession)
            return;
        const saved = restoredSession;
        restoredSession = undefined;
        narrowTab = saved.narrowTab === "refs" ? "refs" : "log";
        if (saved.selectedCommitOid) {
            const hit = findCommitByOid(store.commits, saved.selectedCommitOid);
            if (hit) {
                selectedCommits = [hit];
                uncommittedActive = false;
            }
        }
        else if (saved.tab === "changes" && store.classified.totalChanges > 0 && !store.viewingTarget) {
            uncommittedActive = true;
            selectedCommits = [];
        }
        if (selectedCommits.length === 1)
            loadSingleCommitData(selectedCommits[0].oid);
        renderAll(true);
        inspectorView.setChangesScrollTop(saved.changesScrollTop);
        commitListView.setScrollTop(saved.historyScrollTop);
        refTreeView.setScrollTop(saved.refsScrollTop);
    },
    onExecuteOpen: async (ev) => { if (ev.target.kind === "commit")
        await openCommitByOid(ev.target.oid); },
    onInvalidation: (projectId, notice) => {
        if (projectId !== host.project || host.mode !== "ready")
            return;
        const plan = planGitInvalidation(notice, null);
        refreshCoalescer.schedule({ worktree: plan.reloadWorktree, shared: plan.reloadShared });
    },
    onGitStatus: (raw) => { if (host.mode === "ready") {
        store.applySharedStatus(raw);
        renderAll(true);
    } },
    readView: () => {
        if (host.mode !== "ready")
            return null;
        const selection = currentSelectionText();
        const oid = selectedCommits.length === 1 ? selectedCommits[0]?.oid : undefined;
        return { ...(selectedDiff?.path ? { path: selectedDiff.path } : {}), ...(oid ? { commitOid: oid } : {}), ...(selection ? { selection } : {}) };
    },
});
const store = new GitDataStore(git, () => host.project);
const sessionBucket = new PersistedBucket(ctx, GIT_VIEW_STATE_KEY, host.session, parseGitSessionState);
const refExpandedBucket = new PersistedBucket(ctx, GIT_REF_EXPANDED_KEY, host.project, parseRefExpandedList);
const layoutBucket = new PersistedBucket(ctx, GIT_LAYOUT_STATE_KEY, host.project, parseGitLayoutState);
const saveLayout = () => layoutBucket.save(layoutState, 180);
const loadDetailFiles = (oid, force = false) => void store.loadCommitFiles(oid, force, (id, st) => inspectorView.updateFiles(id, st, selectedCommitFilePath));
const loadDetailMeta = (oid, force = false) => void store.loadCommitDetail(oid, force, (id, st) => inspectorView.updateCommitDetail(id, st));
const loadSingleCommitData = (oid) => { loadDetailFiles(oid); loadDetailMeta(oid); };
function pickInitialSelection() {
    if (store.repoInfo?.subdir) {
        uncommittedActive = true;
        selectedCommits = [];
        return;
    }
    if (store.commits[0]) {
        uncommittedActive = false;
        selectedCommits = [store.commits[0]];
        loadSingleCommitData(store.commits[0].oid);
    }
    else if (store.classified.totalChanges > 0) {
        uncommittedActive = true;
        selectedCommits = [];
    }
}
const currentLocalBranchName = () => store.refs.find((r) => !r.remote && r.current)?.name ?? null;
const resolveUpdateTargets = () => {
    const picked = refTreeView.selectedLocalBranches();
    if (picked.length > 0)
        return picked;
    const cur = currentLocalBranchName();
    return cur ? [cur] : [];
};
const resolvePushTarget = () => refTreeView.selectionCount() > 1 ? null : (refTreeView.singleSelectedLocalBranch() ?? currentLocalBranchName());
const writeHooks = {
    onProgress: (text) => statusBar.showBusy(text),
    onBusyChange: () => { renderRefTree(true); syncToolbar(); },
};
const runUpdate = async (branches) => statusBar.showFeedback(await store.runUpdateBranches(branches, writeHooks));
const pushLifetime = new AbortController();
const runPush = async (branch) => statusBar.showFeedback(await store.runPushBranch(branch, writeHooks, (preview) => confirmPush(preview, pushLifetime.signal)));
function openRefContextMenu(ev) {
    showRefTreeContextMenu({
        menu: contextMenu, ev, currentLocalBranch: currentLocalBranchName(), isViewingForeign: Boolean(store.viewingTarget),
        canBrowseHistory: true, canWrite: store.canWrite, isSubdir: Boolean(store.repoInfo?.subdir),
        onAction: (action, row) => dispatchRefMenuAction(action, row, {
            switchTarget: (t) => void switchHistoryTarget(t), selectStash,
            runUpdate: (b) => void runUpdate(b), runPush: (b) => void runPush(b),
            toggleNode: (r) => refTreeView.toggleNodeByRow(r),
            expandAll: () => refTreeView.expandAll(), collapseAll: () => refTreeView.collapseAll(),
            clearSelection: () => refTreeView.clearSelection(),
        }),
    });
}
function persistSession() {
    if (!host.session || host.mode !== "ready")
        return;
    const vt = store.viewingTarget;
    const onlyCommit = selectedCommits.length === 1 ? selectedCommits[0] : undefined;
    sessionBucket.save({
        tab: uncommittedActive ? "changes" : "history",
        narrowTab: narrowTab === "refs" ? "refs" : "history",
        ...(onlyCommit?.oid ? { selectedCommitOid: onlyCommit.oid } : {}),
        ...(vt ? { viewingRef: vt.ref, viewingKind: vt.kind, ...(vt.kind === "branch" ? { viewingRemote: vt.remote } : {}) } : {}),
        changesScrollTop: Math.round(inspectorView.changesScrollTop),
        historyScrollTop: Math.round(commitListView.scrollTop),
        refsScrollTop: Math.round(refTreeView.scrollTop),
    });
}
function selectStash(stash) {
    inspectorNotice = null;
    selectedStash = stash;
    uncommittedActive = false;
    selectedCommitFilePath = null;
    store.cancelCommitDetailLoad();
    if (layoutMode !== "wide")
        inspectorOverlayOpen = true;
    renderRefTree(true);
    loadDetailFiles(stash.oid);
    renderInspector();
    syncLayout();
}
async function jumpToCommitBranch(branchName) {
    const hit = resolveCommitBranchClick(branchName, store.refs);
    if (layoutState.refsCollapsed) {
        layoutState = { ...layoutState, refsCollapsed: false };
        applyPaneSizes();
        saveLayout();
    }
    await switchHistoryTarget(hit.target);
    if (hit.rowId)
        refTreeView.locateRowById(hit.rowId);
}
async function switchHistoryTarget(nextTarget) {
    inspectorNotice = null;
    selectedStash = null;
    selectedCommitFilePath = null;
    uncommittedActive = false;
    if (layoutMode === "narrow")
        narrowTab = "log";
    if (layoutMode !== "wide")
        inspectorOverlayOpen = false;
    const res = await store.switchTarget(nextTarget, () => { renderCommitList(true); renderRefTree(true); });
    if (res === "stale")
        return;
    if (res === "same") {
        syncLayout();
        renderRefTree(true);
        renderInspector();
        persistSession();
        return;
    }
    const prevOid = selectedCommits.length === 1 ? selectedCommits[0]?.oid : undefined;
    const kept = prevOid ? findCommitByOid(store.commits, prevOid) : undefined;
    selectedCommits = kept ? [kept] : store.commits[0] ? [store.commits[0]] : [];
    if (selectedCommits.length === 1)
        loadSingleCommitData(selectedCommits[0].oid);
    else
        store.cancelCommitLoads();
    renderAll(false);
    refTreeView.revealViewing();
    persistSession();
    host.pushViewNow();
}
const applyPaneSizes = () => applyGitPaneSizes({
    layoutMode, viewportWidth, narrowTab, layout: layoutState, refsCol, inspectorEl: inspectorView.rootEl, leftSplitter, rightSplitter,
});
function syncToolbar() {
    const upd = resolveUpdateTargets();
    toolRail.sync({
        refsCollapsed: layoutState.refsCollapsed, canWrite: store.canWrite,
        updateTargetLabel: upd.length > 1 ? `${upd.length} 个本地分支` : (upd[0] ?? null),
        pushTargetLabel: resolvePushTarget(), busy: store.writeInFlight,
    });
    syncNarrowWrite({
        canWrite: store.canWrite, updateTargetLabel: upd.length > 1 ? `${upd.length} 个本地分支` : (upd[0] ?? null),
        pushTargetLabel: resolvePushTarget(), busy: store.writeInFlight,
    });
}
function syncLayout() {
    app.classList.toggle("is-wide", layoutMode === "wide");
    app.classList.toggle("is-medium", layoutMode === "medium");
    app.classList.toggle("is-narrow", layoutMode === "narrow");
    toolRail.rootEl.hidden = layoutMode === "narrow";
    midCol.hidden = layoutMode === "narrow" && narrowTab === "refs";
    const histLabel = store.commits.length === 0 ? "" : formatCount(store.commits.length, { partial: store.hasMoreCommits });
    const refTotal = store.refs.length + store.worktrees.length + store.stashes.length;
    nTabLog.set(narrowTab === "log", histLabel);
    nTabRefs.set(narrowTab === "refs", refTotal === 0 ? "" : formatCount(refTotal));
    applyPaneSizes();
    inspectorView.setOverlayMode(layoutMode !== "wide", inspectorOverlayOpen);
    syncToolbar();
}
function renderRefTree(preserveScroll) {
    const viewingRowId = resolveViewingRowId({
        canUse110: true, target: store.viewingTarget, selectedStash,
        refs: store.refs, worktrees: store.worktrees, onHistoryTab: true,
    });
    refTreeView.update({
        isSubdir: Boolean(store.repoInfo?.subdir), refs: store.refs, worktrees: store.worktrees, stashes: store.stashes,
        currentBranchLabel: store.branchInfo.label, viewingRowId,
        viewingIsCurrent: !store.viewingTarget && !selectedStash,
        canBrowseRefs: true, busyBranches: store.busyBranches,
        ...(store.refsError ? { refsError: store.refsError } : {}),
        ...(store.wtError ? { wtError: store.wtError } : {}),
        ...(store.stashError ? { stashError: store.stashError } : {}),
        preserveScroll,
    });
}
function renderCommitList(preserveScroll) {
    const cmp = store.compareCurrent();
    commitListView.update({
        isSubdir: Boolean(store.repoInfo?.subdir), commits: store.commits, refs: store.refs,
        classified: store.classified, uncommittedActive, selectedOids: selectedCommits.map((c) => c.oid),
        hasMore: store.hasMoreCommits, loadingMore: store.loadingMoreCommits, banner: store.buildHistoryBanner(),
        hasCompare: Boolean(cmp?.comparable), ...(cmp?.comparable ? { uniqueOids: cmp.uniqueOids } : {}),
        ...(store.logError ? { error: store.logError } : {}), preserveScroll,
    });
}
function renderInspector() {
    if (inspectorNotice) {
        inspectorView.renderNotice(inspectorNotice.title, inspectorNotice.desc, inspectorNotice.meta);
        return;
    }
    if (selectedStash)
        inspectorView.renderStash(selectedStash, store.getFilesState(selectedStash.oid), selectedCommitFilePath);
    else if (uncommittedActive || selectedCommits.length === 0)
        inspectorView.renderUncommitted(store.branchInfo, store.repoInfo, store.classified, selectedDiff, true);
    else if (selectedCommits.length > 1)
        inspectorView.renderMultiCommits(selectedCommits);
    else
        inspectorView.renderCommit(selectedCommits[0], store.repoInfo, store.getFilesState(selectedCommits[0].oid), store.getCommitDetailState(selectedCommits[0].oid), selectedCommitFilePath);
}
const renderAll = (preserveScroll = true) => { renderCommitList(preserveScroll); renderRefTree(preserveScroll); renderInspector(); syncLayout(); };
async function openCommitByOid(oid) {
    if (!host.project)
        return;
    // 连着来两次（agent 连着 show_commit）：先发的要翻几页历史、后到时不能盖掉后发的
    const seq = ++openCommitSeq;
    inspectorNotice = null;
    selectedStash = null;
    uncommittedActive = false;
    selectedCommitFilePath = null;
    if (layoutMode === "narrow")
        narrowTab = "log";
    const hit = await store.findOrFetchCommit(oid);
    if (seq !== openCommitSeq)
        return;
    selectedCommits = hit ? [hit] : [];
    if (layoutMode !== "wide")
        inspectorOverlayOpen = true;
    if (hit)
        loadSingleCommitData(hit.oid);
    else {
        store.cancelCommitLoads();
        inspectorNotice = store.repoInfo?.subdir
            ? { title: "子目录项目无法查看整仓提交", desc: "项目位于 Git 仓库子目录中。", meta: oid }
            : { title: "未在当前历史中找到该提交", desc: "该提交可能位于其他分支或已被清理。", meta: oid };
    }
    renderAll(true);
    persistSession();
    host.pushViewNow();
}
const refreshCoalescer = new GitRefreshCoalescer(async (flags) => {
    if (!host.project || host.mode !== "ready")
        return;
    try {
        const tasks = [];
        if (flags.worktree)
            tasks.push(store.fetchWorktreeState(host.project, (st) => host.shareGitStatus(st)));
        if (flags.shared)
            tasks.push(store.fetchSharedState(host.project, Math.max(LOG_PAGE_SIZE, store.commits.length)));
        await Promise.all(tasks);
        renderAll(true);
    }
    catch { /* 下一次失效通知或手动刷新时重试。 */ }
});
const onKeyDown = (ev) => {
    if (ev.key === "Escape" && !contextMenu.isOpen && inspectorOverlayOpen) {
        inspectorOverlayOpen = false;
        syncLayout();
    }
};
document.addEventListener("keydown", onKeyDown);
const stopSize = observeSize(app, ctx, ({ width, height }) => {
    viewportWidth = width;
    const next = width >= WIDE_BREAKPOINT ? "wide" : width >= MEDIUM_BREAKPOINT ? "medium" : "narrow";
    if (next !== layoutMode) {
        layoutMode = next;
        if (next === "wide")
            inspectorOverlayOpen = false;
    }
    app.classList.toggle("is-short", height < 230);
    syncLayout();
});
window.addEventListener("pagehide", (event) => {
    if (event.persisted)
        return;
    pushLifetime.abort();
    refreshCoalescer.cancel();
    stopSize();
    contextMenu.dispose();
    sessionBucket.dispose();
    refExpandedBucket.dispose();
    layoutBucket.dispose();
    commitListView.dispose();
    refTreeView.dispose();
    inspectorView.dispose();
    document.removeEventListener("keydown", onKeyDown);
    host.dispose();
});
registerGitDebugHooks({
    getMetrics: () => ({
        view: "git", refTotalRows: refTreeView.totalRowCount(), refMountedRows: refTreeView.mountedRowCount(),
        commitTotalRows: commitListView.totalRowCount(), commitMountedRows: commitListView.mountedRowCount(),
        ...inspectorView.getMetrics(), viewingRef: store.viewingTarget?.ref ?? null, layoutMode,
    }),
    ctrl: {
        collapseRefs: () => refTreeView.collapseAll(), expandRefs: () => refTreeView.expandAll(),
        setRefFilter: (q) => refTreeView.setFilter(q), setCommitSearch: (q) => commitListView.setSearch(q),
        selectBranches: (ids) => refTreeView.setSelectedRowIds(ids),
        expandCommitFiles: () => inspectorView.expandAllFiles(),
        selectCommits: (oids) => {
            const picked = store.commits.filter((c) => oids.includes(c.oid));
            selectedCommits = picked;
            uncommittedActive = false;
            selectedStash = null;
            commitListView.setSelectedOids(picked.map((c) => c.oid), false);
            renderInspector();
        },
        triggerUpdate: (branches) => runUpdate(branches), triggerPush: (branch) => runPush(branch),
    },
});
syncLayout();
await host.start(async () => {
    const [savedSess, savedRefExp, savedLayout] = await Promise.all([sessionBucket.load(), refExpandedBucket.load(), layoutBucket.load()]);
    restoredSession = savedSess;
    if (savedRefExp)
        refTreeView.setSavedExpanded(savedRefExp);
    if (savedLayout) {
        layoutState = savedLayout;
        inspectorView.setLayout(layoutState.detailSplit, layoutState.detailCollapsed);
    }
});
