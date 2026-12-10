/**
 * Git 会话视图入口（git.html）：
 * - 按 iframe 自身宽高自动切换版面：≥900px 三栏，640–899px 两栏，<640px 单栏三段切换；
 * - 宿主 ≥1.10 时：点左栏本地/远程分支或工作树只读查看其提交历史，点 Stash 或提交在右栏展示虚拟化变更文件列表；
 * - 宿主 <1.10 时保持既有降级表现（「还看不到」说明，不调用 1.10 接口不报错）；
 * - 160px 极矮时每栏仍仅单层 28px 头部，绝不叠两层顶栏。
 */
import { historyTargetFromRef, historyTargetFromWorktree, resolveViewingRowId, } from "../core/branch-history.js";
import { formatApiError, formatCount, shortOid } from "../core/format.js";
import { GitRefreshCoalescer, planGitInvalidation } from "../core/git-view.js";
import { findCommitByOid } from "../core/open-follow.js";
import { GIT_REF_EXPANDED_KEY, GIT_VIEW_STATE_KEY, parseGitSessionState, parseRefExpandedList, } from "../core/session-state.js";
import { connect, isNotGitRepoError, isNotGrantedError, } from "../sdk/deskmate.js";
import { ChangesListView, HistoryListView } from "./git-changes-history.js";
import { GitDataStore, LOG_PAGE_SIZE } from "./git-data-store.js";
import { GitInspectorView } from "./git-inspector.js";
import { GitRefTreeView } from "./git-ref-tree.js";
import { el, icon, iconButton } from "./icons.js";
import { buildStateView, currentSelectionText, observeSize, PersistedBucket, SessionViewHost } from "./page-runtime.js";
const WIDE_BREAKPOINT = 900;
const MEDIUM_BREAKPOINT = 640;
const ctx = await connect();
let layoutMode = window.innerWidth >= WIDE_BREAKPOINT ? "wide" : window.innerWidth >= MEDIUM_BREAKPOINT ? "medium" : "narrow";
let midTab = "changes";
let narrowTab = "changes";
let selectedDiff = null;
let selectedCommit = null;
let selectedStash = null;
let selectedCommitFilePath = null;
let inspectorOverlayOpen = false;
let restoredSession;
const app = el("div", "app-shell git-shell");
const stage = el("main", "git-stage");
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
// —— 窄屏单行顶栏（仅 < 640px 显示：改动 | 历史 | 分支 + 刷新） ——
const narrowBar = el("header", "view-bar narrow-bar");
const narrowSeg = el("div", "seg-bar");
narrowSeg.setAttribute("role", "tablist");
const makeTabBtn = (label, onClick) => {
    const btn = el("button", "seg-btn");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    const badge = el("span", "seg-count mono");
    badge.hidden = true;
    btn.append(el("span", "", label), badge);
    btn.addEventListener("click", onClick);
    const set = (active, text) => {
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
        if (text !== undefined) {
            badge.textContent = text;
            badge.hidden = !text;
        }
    };
    return { btn, set };
};
const loadDetailFiles = (oid, force = false) => void store.loadCommitFiles(oid, force, (id, st) => inspectorView.updateFiles(id, st, selectedCommitFilePath));
const setTabMode = (nextMid, nextNarrow) => {
    midTab = nextMid;
    narrowTab = nextNarrow;
    if (nextMid === "changes")
        selectedStash = null;
    else if (!selectedCommit && !selectedStash && layoutMode === "wide" && store.commits[0])
        selectCommit(store.commits[0], false);
    syncTabs();
    renderRefTree(true);
    renderInspector();
    persistSession();
};
const nTabChanges = makeTabBtn("改动", () => setTabMode("changes", "changes"));
const nTabHistory = makeTabBtn("历史", () => setTabMode("history", "history"));
const nTabRefs = makeTabBtn("分支", () => { narrowTab = "refs"; syncTabs(); persistSession(); });
narrowSeg.append(nTabChanges.btn, nTabHistory.btn, nTabRefs.btn);
narrowBar.append(narrowSeg, iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => void host.reload(true)));
// —— 左栏：引用树 ——
const refsCol = el("section", "git-col git-col-refs");
refsCol.setAttribute("aria-label", "分支、工作树与 Stash");
const refTreeView = new GitRefTreeView({
    onExpandedChange: (ids) => refExpandedBucket.save(ids),
    onScrollChange: () => persistSession(),
    onSelectBranch: (ref) => { if (store.canUseBranchHistory)
        void switchHistoryTarget(historyTargetFromRef(ref)); },
    onSelectWorktree: (wt) => {
        if (!store.canUseBranchHistory)
            return;
        const t = historyTargetFromWorktree(wt);
        if (t !== "unavailable") {
            void switchHistoryTarget(t);
            return;
        }
        selectedStash = null;
        selectedCommit = null;
        if (layoutMode !== "wide")
            inspectorOverlayOpen = true;
        inspectorView.renderWorktreeUnavailable(wt, store.branchInfo, store.repoInfo);
        syncLayout();
    },
    onSelectStash: (stash) => { if (store.canUseBranchHistory)
        selectStash(stash); },
});
refsCol.appendChild(refTreeView.rootEl);
// —— 中栏：改动 | 历史 ——
const midCol = el("section", "git-col git-col-mid");
midCol.setAttribute("aria-label", "工作区改动与提交历史");
const midHead = el("div", "col-head mid-head");
const midSeg = el("div", "seg-bar mid-seg");
midSeg.setAttribute("role", "tablist");
const mTabChanges = makeTabBtn("改动", () => setTabMode("changes", "changes"));
const mTabHistory = makeTabBtn("历史", () => setTabMode("history", "history"));
midSeg.append(mTabChanges.btn, mTabHistory.btn);
const midContextEl = el("div", "mid-context");
const midBranchChip = el("span", "mid-branch-chip mono");
const midComparePill = Object.assign(el("span", "history-cmp-pill mono"), { hidden: true });
const midReturnBtn = Object.assign(el("button", "return-current-btn"), { type: "button", hidden: true });
midReturnBtn.append(icon("corner-up-left", "ic-xs"), el("span", "", "回当前"));
midReturnBtn.addEventListener("click", () => void switchHistoryTarget(null));
midContextEl.append(midBranchChip, midComparePill, midReturnBtn);
midHead.append(midSeg, midContextEl, iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => void host.reload(true), "mid-refresh-btn"));
const changesView = new ChangesListView((target) => {
    selectedDiff = target;
    changesView.setSelected(target);
    host.openInSession({ kind: "gitDiff", project: host.project, path: target.path });
    host.pushViewNow();
}, () => persistSession());
const historyView = new HistoryListView((commit) => selectCommit(commit, true), () => void store.loadMoreCommits(() => renderAll(true)), () => persistSession(), () => void switchHistoryTarget(null));
midCol.append(midHead, changesView.rootEl, historyView.rootEl);
// —— 右栏：提交详情 & 工作区摘要 ——
const inspectorView = new GitInspectorView({
    onCloseOverlay: () => { inspectorOverlayOpen = false; syncLayout(); },
    onRefresh: () => void host.reload(true),
    onJumpCommit: (oid) => void openCommitByOid(oid),
    onOpenCommitFile: (oid, file) => {
        if (!host.project || !store.canUseCommitFiles)
            return;
        selectedCommitFilePath = file.path;
        host.openInSession({ kind: "gitDiff", project: host.project, path: file.path, commit: oid });
    },
    onRetryCommitFiles: (oid) => loadDetailFiles(oid, true),
});
const colsEl = el("div", "git-cols");
colsEl.append(refsCol, midCol, inspectorView.rootEl);
stage.append(narrowBar, colsEl);
app.append(stage, overlayStage);
document.body.replaceChildren(app);
const showGitError = (title, err) => {
    host.setMode("error");
    overlayStage.replaceChildren(buildStateView({
        iconName: "alert", tone: "danger", title, desc: formatApiError(err, "请稍后重试。"),
        extra: [iconButton("refresh", `重试${title}`, () => void host.reload(false))],
    }));
};
function renderGitSkeleton() {
    const wrapEl = el("div", "skel-body");
    for (const colWidths of [[54, 72, 62], [68, 52, 76], [48, 64, 58]]) {
        const col = el("div", "skel-col");
        for (const w of colWidths)
            col.appendChild(Object.assign(el("span", "skel-line"), { style: `width:${w}%` }));
        wrapEl.appendChild(col);
    }
    overlayStage.replaceChildren(wrapEl);
}
const host = new SessionViewHost({
    ctx,
    viewId: "git",
    overlayEl: overlayStage,
    emptyIcon: "git-branch",
    loadingTitle: "正在读取 Git 信息…",
    acceptsTarget: (t) => t.kind === "commit",
    pendingHint: (ev) => (ev.target.kind === "commit" ? `提交 ${shortOid(ev.target.oid)}` : undefined),
    onModeChange: (m) => {
        const ok = m === "ready";
        stage.hidden = !ok;
        overlayStage.hidden = ok;
        if (m === "loading")
            renderGitSkeleton();
    },
    loadView: async (projectId, keepSelection, token) => {
        if (!keepSelection) {
            selectedDiff = null;
            selectedCommit = null;
            selectedStash = null;
            selectedCommitFilePath = null;
            inspectorOverlayOpen = false;
            store.resetForReload();
        }
        try {
            store.repoInfo = await ctx.git.repo(projectId);
            if (host.isStale(token))
                return "other";
        }
        catch (err) {
            if (host.isStale(token))
                return "other";
            if (isNotGrantedError(err))
                return "unauthorized";
            host.stopWatch();
            if (isNotGitRepoError(err)) {
                host.setMode("not-repo");
                overlayStage.replaceChildren(buildStateView({
                    iconName: "git-branch", tone: "warn", title: "当前项目不是 Git 仓库",
                    desc: "该目录不在任何 Git 工作树中，无法读取分支、改动与提交历史。",
                }));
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
            if (isNotGrantedError(err))
                return "unauthorized";
            showGitError("读取 Git 状态失败", err);
            return "other";
        }
        renderAll(keepSelection);
        return "ready";
    },
    onDefaultAfterLoad: async (_pid, keepSelection) => {
        if (keepSelection || !restoredSession)
            return;
        const saved = restoredSession;
        restoredSession = undefined;
        midTab = saved.tab;
        narrowTab = saved.narrowTab;
        if (saved.selectedCommitOid)
            selectedCommit = findCommitByOid(store.commits, saved.selectedCommitOid) ?? null;
        if (!selectedCommit && midTab === "history" && layoutMode === "wide" && store.commits[0])
            selectedCommit = store.commits[0];
        if (selectedCommit)
            loadDetailFiles(selectedCommit.oid);
        renderAll(true);
        changesView.setScrollTop(saved.changesScrollTop);
        historyView.setScrollTop(saved.historyScrollTop);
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
        return {
            ...(selectedDiff?.path ? { path: selectedDiff.path } : {}),
            ...(selectedCommit?.oid ? { commitOid: selectedCommit.oid } : {}),
            ...(selection ? { selection } : {}),
        };
    },
});
const store = new GitDataStore(ctx, () => host.project);
const sessionBucket = new PersistedBucket(ctx, GIT_VIEW_STATE_KEY, host.session, parseGitSessionState);
const refExpandedBucket = new PersistedBucket(ctx, GIT_REF_EXPANDED_KEY, host.project, parseRefExpandedList);
function persistSession() {
    if (!host.session || host.mode !== "ready")
        return;
    const vt = store.viewingTarget;
    sessionBucket.save({
        tab: midTab,
        narrowTab,
        ...(selectedCommit?.oid ? { selectedCommitOid: selectedCommit.oid } : {}),
        ...(vt
            ? { viewingRef: vt.ref, viewingKind: vt.kind, ...(vt.kind === "branch" ? { viewingRemote: vt.remote } : {}) }
            : {}),
        changesScrollTop: Math.round(changesView.scrollTop),
        historyScrollTop: Math.round(historyView.scrollTop),
        refsScrollTop: Math.round(refTreeView.scrollTop),
    });
}
function renderMidContext() {
    const banner = store.buildHistoryBanner();
    midContextEl.classList.toggle("is-history", midTab === "history" || banner.isForeign);
    midBranchChip.classList.toggle("is-foreign", banner.isForeign);
    midBranchChip.classList.toggle("is-loading", Boolean(banner.loading));
    midBranchChip.replaceChildren(icon(banner.icon, "ic-xs"), el("span", "", banner.label));
    midBranchChip.title = banner.title;
    midComparePill.hidden = !banner.isForeign || !banner.compareText;
    if (banner.compareText) {
        midComparePill.textContent = banner.compareText;
        midComparePill.title = banner.compareTitle ?? "";
    }
    midReturnBtn.hidden = !banner.isForeign;
    midReturnBtn.title = `回到当前检出分支 ${store.branchInfo.label}`;
}
function selectCommit(commit, openOverlayOnNarrow) {
    selectedStash = null;
    selectedCommit = commit;
    selectedCommitFilePath = null;
    historyView.setSelectedOid(commit.oid);
    if (openOverlayOnNarrow && layoutMode !== "wide")
        inspectorOverlayOpen = true;
    renderRefTree(true);
    loadDetailFiles(commit.oid);
    renderInspector();
    syncLayout();
    persistSession();
    host.pushViewNow();
}
function selectStash(stash) {
    selectedStash = stash;
    selectedCommitFilePath = null;
    if (layoutMode !== "wide")
        inspectorOverlayOpen = true;
    renderRefTree(true);
    loadDetailFiles(stash.oid);
    renderInspector();
    syncLayout();
}
async function switchHistoryTarget(nextTarget) {
    selectedStash = null;
    selectedCommitFilePath = null;
    midTab = "history";
    narrowTab = "history";
    if (layoutMode !== "wide")
        inspectorOverlayOpen = false;
    const res = await store.switchTarget(nextTarget, () => { renderMidContext(); syncTabs(); renderRefTree(true); });
    if (res === "stale")
        return;
    if (res === "same") {
        syncTabs();
        renderRefTree(true);
        renderInspector();
        persistSession();
        return;
    }
    const kept = selectedCommit ? findCommitByOid(store.commits, selectedCommit.oid) : undefined;
    selectedCommit = kept ?? (layoutMode === "wide" ? (store.commits[0] ?? null) : null);
    if (selectedCommit)
        loadDetailFiles(selectedCommit.oid);
    renderAll(false);
    refTreeView.revealViewing();
    persistSession();
    host.pushViewNow();
}
function syncTabs() {
    const isChanges = midTab === "changes";
    const changeCount = store.classified.totalChanges === 0 ? "" : formatCount(store.classified.totalChanges);
    const histLabel = store.commits.length === 0 ? "" : formatCount(store.commits.length, { partial: store.hasMoreCommits });
    const refTotal = store.refs.length + store.worktrees.length + store.stashes.length;
    const refLabel = refTotal === 0 ? "" : formatCount(refTotal);
    mTabChanges.set(isChanges, changeCount);
    mTabHistory.set(!isChanges, histLabel);
    nTabChanges.set(narrowTab === "changes", changeCount);
    nTabHistory.set(narrowTab === "history", histLabel);
    nTabRefs.set(narrowTab === "refs", refLabel);
    changesView.rootEl.hidden = layoutMode === "narrow" ? narrowTab !== "changes" : !isChanges;
    historyView.rootEl.hidden = layoutMode === "narrow" ? narrowTab !== "history" : isChanges;
    renderMidContext();
    syncLayout();
}
function syncLayout() {
    app.classList.toggle("is-wide", layoutMode === "wide");
    app.classList.toggle("is-medium", layoutMode === "medium");
    app.classList.toggle("is-narrow", layoutMode === "narrow");
    refsCol.hidden = layoutMode === "narrow" && narrowTab !== "refs";
    midCol.hidden = layoutMode === "narrow" && narrowTab === "refs";
    inspectorView.setOverlayMode(layoutMode !== "wide", inspectorOverlayOpen);
}
function renderRefTree(preserveScroll) {
    const viewingRowId = resolveViewingRowId({
        canUse110: store.canUseBranchHistory,
        target: store.viewingTarget,
        selectedStash,
        refs: store.refs,
        worktrees: store.worktrees,
        onHistoryTab: midTab === "history",
    });
    refTreeView.update({
        isSubdir: Boolean(store.repoInfo?.subdir),
        refs: store.refs,
        worktrees: store.worktrees,
        stashes: store.stashes,
        viewingRowId,
        canBrowseRefs: store.canUseBranchHistory,
        ...(store.refsError ? { refsError: store.refsError } : {}),
        ...(store.wtError ? { wtError: store.wtError } : {}),
        ...(store.stashError ? { stashError: store.stashError } : {}),
        preserveScroll,
    });
}
function renderInspector() {
    if (selectedStash) {
        inspectorView.renderStash(selectedStash, store.getFilesState(selectedStash.oid), selectedCommitFilePath);
        return;
    }
    if (selectedCommit && (midTab === "history" || inspectorOverlayOpen)) {
        inspectorView.renderCommit(selectedCommit, store.repoInfo, store.getFilesState(selectedCommit.oid), selectedCommitFilePath);
    }
    else {
        inspectorView.renderSummary(store.branchInfo, store.repoInfo, store.classified);
    }
}
function renderAll(preserveScroll = true) {
    const cmp = store.compareCurrent();
    changesView.update(store.classified, selectedDiff, preserveScroll);
    historyView.update({
        isSubdir: Boolean(store.repoInfo?.subdir),
        commits: store.commits,
        selectedOid: selectedCommit?.oid ?? null,
        hasMore: store.hasMoreCommits,
        loadingMore: store.loadingMoreCommits,
        banner: store.buildHistoryBanner(),
        hasCompare: Boolean(cmp?.comparable),
        ...(cmp?.comparable ? { uniqueOids: cmp.uniqueOids } : {}),
        ...(store.logError ? { error: store.logError } : {}),
        preserveScroll,
    });
    renderRefTree(preserveScroll);
    syncTabs();
    renderInspector();
}
async function openCommitByOid(oid) {
    if (!host.project)
        return;
    selectedStash = null;
    midTab = "history";
    narrowTab = "history";
    const hit = await store.findOrFetchCommit(oid);
    selectedCommit = hit ?? null;
    selectedCommitFilePath = null;
    if (layoutMode !== "wide")
        inspectorOverlayOpen = true;
    if (hit)
        loadDetailFiles(hit.oid);
    renderAll(true);
    if (!hit)
        inspectorView.renderCommitMissing(oid, Boolean(store.repoInfo?.subdir), store.branchInfo, store.repoInfo);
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
    catch (err) {
        if (isNotGrantedError(err))
            host.showUnauthorized();
    }
});
const onKeyDown = (ev) => {
    if (ev.key === "Escape" && inspectorOverlayOpen) {
        inspectorOverlayOpen = false;
        syncLayout();
    }
};
document.addEventListener("keydown", onKeyDown);
const stopSize = observeSize(app, ctx, ({ width, height }) => {
    const next = width >= WIDE_BREAKPOINT ? "wide" : width >= MEDIUM_BREAKPOINT ? "medium" : "narrow";
    if (next !== layoutMode) {
        layoutMode = next;
        if (next === "wide")
            inspectorOverlayOpen = false;
        syncTabs();
        renderInspector();
    }
    app.classList.toggle("is-short", height < 200);
});
ctx.onDispose?.(() => {
    refreshCoalescer.cancel();
    stopSize();
    sessionBucket.dispose();
    refExpandedBucket.dispose();
    changesView.dispose();
    historyView.dispose();
    refTreeView.dispose();
    inspectorView.dispose();
    document.removeEventListener("keydown", onKeyDown);
    host.dispose();
});
globalThis.__WORKSPACE_METRICS__ = () => ({
    view: "git",
    refTotalRows: refTreeView.totalRowCount(),
    refMountedRows: refTreeView.mountedRowCount(),
    ...inspectorView.getMetrics(),
    viewingRef: store.viewingTarget?.ref ?? null,
    layoutMode,
});
globalThis.__GIT_TEST_CTRL__ = {
    collapseRefs: () => refTreeView.collapseAll(),
    expandRefs: () => refTreeView.expandAllSections(),
    setRefFilter: (q) => refTreeView.setFilter(q),
};
syncTabs();
await host.start(async () => {
    const [savedSess, savedRefExp] = await Promise.all([sessionBucket.load(), refExpandedBucket.load()]);
    restoredSession = savedSess;
    if (savedRefExp)
        refTreeView.setSavedExpanded(savedRefExp);
});
