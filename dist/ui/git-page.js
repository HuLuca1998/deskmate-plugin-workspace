/**
 * Git 会话视图入口（git.html）：
 * - 按 iframe 自身宽高自动切换版面：≥900px 三栏（引用树 | 改动/历史 | 提交详情/摘要），640–899px 两栏，<640px 一栏三段切换；
 * - 160px 极矮时每栏仅单层 28px 头部，绝不叠两层顶栏；
 * - 点改动文件经 ctx.open({ kind: "gitDiff" }, { session }) 在同对话预览视图打开行内 Diff；
 * - 分支树展开/折叠按项目存 ctx.data，页签/滚动位置/选中提交按对话存 ctx.data（LRU 50）。
 */
import { formatApiError, formatCount, shortOid } from "../core/format.js";
import { classifyGitStatus, summarizeBranch } from "../core/git-status.js";
import { GitRefreshCoalescer, hasMoreCommitPages, planGitInvalidation, } from "../core/git-view.js";
import { findCommitByOid } from "../core/open-follow.js";
import { GIT_REF_EXPANDED_KEY, GIT_VIEW_STATE_KEY, parseGitSessionState, parseRefExpandedList, } from "../core/session-state.js";
import { connect, isNotGitRepoError, isNotGrantedError, } from "../sdk/deskmate.js";
import { ChangesListView, HistoryListView } from "./git-changes-history.js";
import { GitInspectorView } from "./git-inspector.js";
import { GitRefTreeView } from "./git-ref-tree.js";
import { el, icon, iconButton } from "./icons.js";
import { buildStateView, currentSelectionText, observeSize, PersistedBucket, SessionViewHost } from "./page-runtime.js";
const WIDE_BREAKPOINT = 900;
const MEDIUM_BREAKPOINT = 640;
const LOG_PAGE_SIZE = 50;
const COMMIT_SEARCH_BATCH = 200;
const COMMIT_SEARCH_MAX_BATCHES = 5;
const ctx = await connect();
let repoInfo = null;
let classified = classifyGitStatus(null);
let branchInfo = summarizeBranch(null);
let commits = [];
let refs = [];
let worktrees = [];
let stashes = [];
let lastStagedNumstat = [];
let lastUnstagedNumstat = [];
let hasMoreCommits = true;
let loadingMoreCommits = false;
let logError;
let refsError;
let wtError;
let stashError;
let layoutMode = window.innerWidth >= WIDE_BREAKPOINT ? "wide" : window.innerWidth >= MEDIUM_BREAKPOINT ? "medium" : "narrow";
let midTab = "changes";
let narrowTab = "changes";
let selectedDiff = null;
let selectedCommit = null;
let inspectorOverlayOpen = false;
let restoredSession;
const app = el("div", "app-shell git-shell");
const stage = el("main", "git-stage");
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
const wrap = (p) => p.then((val) => ({ ok: true, val }), (err) => ({ ok: false, err }));
// —— 窄屏单行顶栏（仅 < 640px 显示：改动 | 历史 | 分支 + 刷新） ——
const narrowBar = el("header", "view-bar narrow-bar");
const narrowSeg = el("div", "seg-bar");
narrowSeg.setAttribute("role", "tablist");
const makeTabBtn = (label, onClick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-btn";
    b.setAttribute("role", "tab");
    const badge = el("span", "seg-count mono");
    badge.hidden = true;
    b.append(el("span", "", label), badge);
    b.addEventListener("click", onClick);
    return { btn: b, badge };
};
const nTabChanges = makeTabBtn("改动", () => { narrowTab = "changes"; midTab = "changes"; syncTabs(); persistSession(); });
const nTabHistory = makeTabBtn("历史", () => { narrowTab = "history"; midTab = "history"; syncTabs(); persistSession(); });
const nTabRefs = makeTabBtn("分支", () => { narrowTab = "refs"; syncTabs(); persistSession(); });
narrowSeg.append(nTabChanges.btn, nTabHistory.btn, nTabRefs.btn);
const narrowRefreshBtn = iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => { void host.reload(true); });
narrowBar.append(narrowSeg, narrowRefreshBtn);
// —— 左栏：引用树 ——
const refsCol = el("section", "git-col git-col-refs");
refsCol.setAttribute("aria-label", "分支、工作树与 Stash");
const refTreeView = new GitRefTreeView({
    onExpandedChange: (ids) => refExpandedBucket.save(ids),
    onScrollChange: () => persistSession(),
});
refsCol.appendChild(refTreeView.rootEl);
// —— 中栏：改动 | 历史 ——
const midCol = el("section", "git-col git-col-mid");
midCol.setAttribute("aria-label", "工作区改动与提交历史");
const midHead = el("div", "col-head mid-head");
const midSeg = el("div", "seg-bar mid-seg");
midSeg.setAttribute("role", "tablist");
const mTabChanges = makeTabBtn("改动", () => {
    midTab = "changes";
    narrowTab = "changes";
    syncTabs();
    renderInspector();
    persistSession();
});
const mTabHistory = makeTabBtn("历史", () => {
    midTab = "history";
    narrowTab = "history";
    syncTabs();
    renderInspector();
    persistSession();
});
midSeg.append(mTabChanges.btn, mTabHistory.btn);
const midBranchBadge = el("span", "mid-branch-chip mono");
const midRefreshBtn = iconButton("refresh", "刷新 Git 状态、分支与提交历史", () => { void host.reload(true); }, "mid-refresh-btn");
midHead.append(midSeg, midBranchBadge, midRefreshBtn);
const changesView = new ChangesListView((target) => {
    selectedDiff = target;
    changesView.setSelected(target);
    // 点改动文件统一经 ctx.open 交由同对话「预览」视图展示行内 Diff
    host.openInSession({ kind: "gitDiff", project: host.project, path: target.path });
    host.pushViewNow();
}, () => persistSession());
const historyView = new HistoryListView((commit) => {
    selectedCommit = commit;
    historyView.setSelectedOid(commit.oid);
    if (layoutMode !== "wide")
        inspectorOverlayOpen = true;
    renderInspector();
    syncLayout();
    persistSession();
    host.pushViewNow();
}, () => void loadMoreCommits(), () => persistSession());
midCol.append(midHead, changesView.rootEl, historyView.rootEl);
// —— 右栏：提交详情 & 工作区摘要 ——
const inspectorView = new GitInspectorView({
    onCloseOverlay: () => { inspectorOverlayOpen = false; syncLayout(); },
    onRefresh: () => { void host.reload(true); },
    onJumpCommit: (oid) => { void openCommitByOid(oid); },
});
const colsEl = el("div", "git-cols");
colsEl.append(refsCol, midCol, inspectorView.rootEl);
stage.append(narrowBar, colsEl);
app.append(stage, overlayStage);
document.body.replaceChildren(app);
async function fetchWorktreeState(projectId) {
    const [statusRes, stagedStat, unstagedStat] = await Promise.all([
        ctx.git.status(projectId),
        ctx.git.numstat(projectId, { staged: true }).catch(() => []),
        ctx.git.numstat(projectId, { staged: false }).catch(() => []),
    ]);
    if (projectId !== host.project)
        return false;
    lastStagedNumstat = stagedStat;
    lastUnstagedNumstat = unstagedStat;
    classified = classifyGitStatus(statusRes, { stagedNumstat: stagedStat, unstagedNumstat: unstagedStat });
    branchInfo = summarizeBranch(statusRes);
    host.shareGitStatus(statusRes);
    return true;
}
async function fetchSharedState(projectId, keepCount) {
    if (repoInfo?.subdir) {
        commits = [];
        refs = [];
        worktrees = [];
        stashes = [];
        logError = refsError = wtError = stashError = undefined;
        hasMoreCommits = false;
        return true;
    }
    const [logOut, refsOut, wtOut, stashOut] = await Promise.all([
        wrap(ctx.git.log(projectId, { limit: keepCount, skip: 0 })),
        wrap(ctx.git.refs(projectId)),
        wrap(ctx.git.worktrees(projectId)),
        wrap(ctx.git.stashes(projectId)),
    ]);
    if (projectId !== host.project)
        return false;
    if (logOut.ok) {
        commits = logOut.val;
        logError = undefined;
        hasMoreCommits = hasMoreCommitPages(false, commits.length, keepCount);
    }
    else
        logError = formatApiError(logOut.err, "读取提交历史失败");
    if (refsOut.ok) {
        refs = refsOut.val;
        refsError = undefined;
    }
    else
        refsError = formatApiError(refsOut.err, "读取分支失败");
    if (wtOut.ok) {
        worktrees = wtOut.val;
        wtError = undefined;
    }
    else
        wtError = formatApiError(wtOut.err, "读取工作树失败");
    if (stashOut.ok) {
        stashes = stashOut.val;
        stashError = undefined;
    }
    else
        stashError = formatApiError(stashOut.err, "读取 Stash 失败");
    return true;
}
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
            inspectorOverlayOpen = false;
            commits = [];
            hasMoreCommits = true;
            logError = refsError = wtError = stashError = undefined;
        }
        try {
            repoInfo = await ctx.git.repo(projectId);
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
            else {
                showGitError("读取 Git 信息失败", err);
            }
            return "other";
        }
        try {
            const keepCount = keepSelection ? Math.max(LOG_PAGE_SIZE, commits.length) : LOG_PAGE_SIZE;
            const [okWt] = await Promise.all([fetchWorktreeState(projectId), fetchSharedState(projectId, keepCount)]);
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
        if (saved.selectedCommitOid) {
            const hit = findCommitByOid(commits, saved.selectedCommitOid);
            if (hit)
                selectedCommit = hit;
        }
        syncTabs();
        renderInspector();
        changesView.setScrollTop(saved.changesScrollTop);
        historyView.setScrollTop(saved.historyScrollTop);
        refTreeView.setScrollTop(saved.refsScrollTop);
    },
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "commit")
            await openCommitByOid(ev.target.oid);
    },
    onInvalidation: (projectId, notice) => {
        if (projectId !== host.project || host.mode !== "ready")
            return;
        const plan = planGitInvalidation(notice, null);
        refreshCoalescer.schedule({ worktree: plan.reloadWorktree, shared: plan.reloadShared });
    },
    onGitStatus: (raw) => {
        if (host.mode !== "ready")
            return;
        classified = classifyGitStatus(raw, { stagedNumstat: lastStagedNumstat, unstagedNumstat: lastUnstagedNumstat });
        branchInfo = summarizeBranch(raw);
        renderAll(true);
    },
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
const sessionBucket = new PersistedBucket(ctx, GIT_VIEW_STATE_KEY, host.session, parseGitSessionState);
const refExpandedBucket = new PersistedBucket(ctx, GIT_REF_EXPANDED_KEY, host.project, parseRefExpandedList);
function persistSession() {
    if (!host.session || host.mode !== "ready")
        return;
    sessionBucket.save({
        tab: midTab,
        narrowTab,
        ...(selectedCommit?.oid ? { selectedCommitOid: selectedCommit.oid } : {}),
        changesScrollTop: Math.round(changesView.scrollTop),
        historyScrollTop: Math.round(historyView.scrollTop),
        refsScrollTop: Math.round(refTreeView.scrollTop),
    });
}
function syncTabs() {
    const isChanges = midTab === "changes";
    mTabChanges.btn.classList.toggle("is-active", isChanges);
    mTabChanges.btn.setAttribute("aria-selected", String(isChanges));
    mTabHistory.btn.classList.toggle("is-active", !isChanges);
    mTabHistory.btn.setAttribute("aria-selected", String(!isChanges));
    nTabChanges.btn.classList.toggle("is-active", narrowTab === "changes");
    nTabChanges.btn.setAttribute("aria-selected", String(narrowTab === "changes"));
    nTabHistory.btn.classList.toggle("is-active", narrowTab === "history");
    nTabHistory.btn.setAttribute("aria-selected", String(narrowTab === "history"));
    nTabRefs.btn.classList.toggle("is-active", narrowTab === "refs");
    nTabRefs.btn.setAttribute("aria-selected", String(narrowTab === "refs"));
    const changeCount = formatCount(classified.totalChanges);
    mTabChanges.badge.textContent = changeCount;
    mTabChanges.badge.hidden = classified.totalChanges === 0;
    nTabChanges.badge.textContent = changeCount;
    nTabChanges.badge.hidden = classified.totalChanges === 0;
    const histLabel = commits.length === 0 ? "" : formatCount(commits.length, { partial: hasMoreCommits });
    mTabHistory.badge.textContent = histLabel;
    mTabHistory.badge.hidden = !histLabel;
    nTabHistory.badge.textContent = histLabel;
    nTabHistory.badge.hidden = !histLabel;
    const refTotal = refs.length + worktrees.length + stashes.length;
    nTabRefs.badge.textContent = formatCount(refTotal);
    nTabRefs.badge.hidden = refTotal === 0;
    const showChanges = layoutMode === "narrow" ? narrowTab === "changes" : isChanges;
    const showHistory = layoutMode === "narrow" ? narrowTab === "history" : !isChanges;
    changesView.rootEl.hidden = !showChanges;
    historyView.rootEl.hidden = !showHistory;
    syncLayout();
}
function syncLayout() {
    app.classList.toggle("is-wide", layoutMode === "wide");
    app.classList.toggle("is-medium", layoutMode === "medium");
    app.classList.toggle("is-narrow", layoutMode === "narrow");
    refsCol.hidden = layoutMode === "narrow" && narrowTab !== "refs";
    midCol.hidden = layoutMode === "narrow" && narrowTab === "refs";
    const isOverlay = layoutMode !== "wide";
    inspectorView.setOverlayMode(isOverlay, inspectorOverlayOpen);
}
function renderInspector() {
    if (selectedCommit && (midTab === "history" || inspectorOverlayOpen)) {
        inspectorView.renderCommit(selectedCommit, branchInfo, repoInfo);
    }
    else {
        inspectorView.renderSummary(branchInfo, repoInfo, classified);
    }
}
function renderAll(preserveScroll = true) {
    midBranchBadge.replaceChildren(icon("git-branch", "ic-xs"), el("span", "", branchInfo.label));
    midBranchBadge.title = branchInfo.oid ? `HEAD ${branchInfo.oid}` : branchInfo.label;
    changesView.update(classified, selectedDiff, preserveScroll);
    historyView.update({
        isSubdir: Boolean(repoInfo?.subdir),
        commits,
        selectedOid: selectedCommit?.oid ?? null,
        hasMore: hasMoreCommits,
        loadingMore: loadingMoreCommits,
        ...(logError ? { error: logError } : {}),
        preserveScroll,
    });
    refTreeView.update({
        isSubdir: Boolean(repoInfo?.subdir),
        refs,
        worktrees,
        stashes,
        ...(refsError ? { refsError } : {}),
        ...(wtError ? { wtError } : {}),
        ...(stashError ? { stashError } : {}),
        preserveScroll,
    });
    syncTabs();
    renderInspector();
}
async function openCommitByOid(oid) {
    if (!host.project)
        return;
    midTab = "history";
    narrowTab = "history";
    let hit = findCommitByOid(commits, oid);
    for (let step = 0; step < COMMIT_SEARCH_MAX_BATCHES && !hit && !repoInfo?.subdir && hasMoreCommits; step++) {
        const batch = await ctx.git.log(host.project, { limit: COMMIT_SEARCH_BATCH, skip: commits.length }).catch(() => []);
        if (batch.length)
            commits = [...commits, ...batch];
        hasMoreCommits = hasMoreCommitPages(false, batch.length, COMMIT_SEARCH_BATCH);
        hit = findCommitByOid(batch, oid);
    }
    selectedCommit = hit ?? null;
    if (layoutMode !== "wide")
        inspectorOverlayOpen = true;
    renderAll(true);
    if (hit)
        inspectorView.renderCommit(hit, branchInfo, repoInfo);
    else
        inspectorView.renderCommitMissing(oid, Boolean(repoInfo?.subdir), branchInfo, repoInfo);
    persistSession();
    host.pushViewNow();
}
async function loadMoreCommits() {
    if (!host.project || repoInfo?.subdir || !hasMoreCommits)
        return;
    loadingMoreCommits = true;
    logError = undefined;
    renderAll(true);
    try {
        const page = await ctx.git.log(host.project, { limit: LOG_PAGE_SIZE, skip: commits.length });
        commits = [...commits, ...page];
        hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
    }
    catch (err) {
        logError = formatApiError(err, "加载更早提交失败");
    }
    finally {
        loadingMoreCommits = false;
        renderAll(true);
    }
}
const refreshCoalescer = new GitRefreshCoalescer(async (flags) => {
    if (!host.project || host.mode !== "ready")
        return;
    try {
        const tasks = [];
        if (flags.worktree)
            tasks.push(fetchWorktreeState(host.project));
        if (flags.shared)
            tasks.push(fetchSharedState(host.project, Math.max(LOG_PAGE_SIZE, commits.length)));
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
    document.removeEventListener("keydown", onKeyDown);
    host.dispose();
});
globalThis.__WORKSPACE_METRICS__ = () => ({
    view: "git",
    refTotalRows: refTreeView.totalRowCount(),
    refMountedRows: refTreeView.mountedRowCount(),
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
