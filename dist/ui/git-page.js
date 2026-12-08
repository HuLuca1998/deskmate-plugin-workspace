import { buildConflictDiff, buildUntrackedDiff, parseUnifiedDiff } from "../core/diff.js";
import { formatApiError, shortOid } from "../core/format.js";
import { classifyGitStatus, GIT_STATUS_TOPIC, parseGitStatusMessage, summarizeBranch } from "../core/git-status.js";
import { describeUpstream, GitRefreshCoalescer, hasMoreCommitPages, planGitInvalidation, resolveSelectedDiffTarget, } from "../core/git-view.js";
import { findCommitByOid, pickGitDiffForPath } from "../core/open-follow.js";
import { connect, isNotGitRepoError, isNotGrantedError, } from "../sdk/deskmate.js";
import { GitDetailView } from "./git-detail.js";
import { ChangesListView, HistoryListView, renderBranchSummary, renderLocalMeta, renderRemoteTop } from "./git-lists.js";
import { el, icon, iconButton } from "./icons.js";
import { bindWidthBreakpoint, currentSelectionText, WorkspacePageHost } from "./page-runtime.js";
import { buildStateView } from "./project-bar.js";
/** 设计稿 E：≥ 640px「本地 | 线上」两栏并排，< 640px 顶部两段切换。 */
const NARROW_BREAKPOINT = 640;
const LOG_PAGE_SIZE = 50;
const COMMIT_SEARCH_BATCH = 200;
const COMMIT_SEARCH_MAX_BATCHES = 5;
const ctx = await connect();
let repoInfo = null;
let classified = classifyGitStatus(null);
let branchInfo = summarizeBranch(null);
let commits = [];
let hasMoreCommits = true;
let loadingMoreCommits = false;
let logError;
let refsError;
let wtError;
let stashError;
let refs = [];
let worktrees = [];
let stashes = [];
let lastStagedNumstat = [];
let lastUnstagedNumstat = [];
let narrowCol = "local";
let isNarrow = window.innerWidth < NARROW_BREAKPOINT;
let detailOpen = false;
let detailSide = "right";
let selectedDiff = null;
let selectedCommit = null;
let diffToken = 0;
const app = el("div", "app-shell");
const topbar = el("header", "topbar git-topbar");
const topbarSep = el("span", "topbar-sep");
const branchSummaryEl = el("div", "branch-summary");
const topActions = el("div", "topbar-actions");
const stage = el("main", "git-stage");
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
const refreshBtn = iconButton("refresh", "刷新 Git 状态、历史与分支", () => { if (host.currentProject)
    void host.reloadProject(true); });
const wrapSettled = (p) => p.then((val) => ({ ok: true, val }), (err) => ({ ok: false, err }));
const host = new WorkspacePageHost({
    ctx, overlayEl: overlayStage, emptyIcon: "git-branch",
    emptyDesc: "在 Deskmate 中打开一个 Git 项目后，即可在这里查看分支、改动与提交历史。",
    loadingTitle: "正在读取 Git 信息…",
    acceptsTarget: (t) => t.kind === "gitDiff" || t.kind === "commit",
    pendingHint: (ev) => ev.target.kind === "gitDiff" ? ev.target.path : ev.target.kind === "commit" ? `提交 ${shortOid(ev.target.oid)}` : undefined,
    onModeChange: (nextMode) => {
        const ready = nextMode === "ready";
        stage.hidden = !ready;
        overlayStage.hidden = ready;
        topbarSep.hidden = !ready;
        branchSummaryEl.hidden = !ready;
    },
    onProjectReset: () => { refreshCoalescer.cancel(); closeDetail(); },
    loadProject: async (projectId, keepSelection, token) => {
        if (!keepSelection) {
            selectedDiff = null;
            selectedCommit = null;
            detailOpen = false;
            commits = [];
            hasMoreCommits = true;
            logError = refsError = wtError = stashError = undefined;
        }
        try {
            repoInfo = await ctx.git.repo(projectId);
            if (host.isStale(token, projectId))
                return "other";
        }
        catch (err) {
            if (host.isStale(token, projectId))
                return "other";
            if (isNotGrantedError(err))
                return "unauthorized";
            host.stopWatch();
            host.setMode(isNotGitRepoError(err) ? "not-repo" : "error");
            overlayStage.replaceChildren(isNotGitRepoError(err)
                ? buildStateView({ iconName: "git-branch", tone: "warn", title: "当前项目不是 Git 仓库", desc: "该目录不在任何 Git 工作树中，无法读取分支、改动与提交历史。" })
                : buildStateView({
                    iconName: "alert", tone: "danger", title: "读取 Git 信息失败",
                    desc: formatApiError(err, "请稍后重试。"),
                    extra: [iconButton("refresh", "重试读取 Git 信息", () => void host.reloadProject(false))],
                }));
            return "other";
        }
        try {
            const sub = repoInfo.subdir;
            const keepCount = keepSelection ? Math.max(LOG_PAGE_SIZE, commits.length) : LOG_PAGE_SIZE;
            const [statusRes, stagedStat, unstagedStat, logOut, refsOut, wtOut, stashOut] = await Promise.all([
                ctx.git.status(projectId),
                ctx.git.numstat(projectId, { staged: true }).catch(() => []),
                ctx.git.numstat(projectId, { staged: false }).catch(() => []),
                sub ? Promise.resolve({ ok: true, val: [] }) : wrapSettled(ctx.git.log(projectId, { limit: keepCount, skip: 0 })),
                sub ? Promise.resolve({ ok: true, val: [] }) : wrapSettled(ctx.git.refs(projectId)),
                sub ? Promise.resolve({ ok: true, val: [] }) : wrapSettled(ctx.git.worktrees(projectId)),
                sub ? Promise.resolve({ ok: true, val: [] }) : wrapSettled(ctx.git.stashes(projectId)),
            ]);
            if (host.isStale(token, projectId))
                return "other";
            lastStagedNumstat = stagedStat;
            lastUnstagedNumstat = unstagedStat;
            classified = classifyGitStatus(statusRes, { stagedNumstat: stagedStat, unstagedNumstat: unstagedStat });
            branchInfo = summarizeBranch(statusRes);
            void ctx.broadcast(GIT_STATUS_TOPIC, { project: projectId, status: statusRes }).catch(() => { });
            commits = logOut.ok ? logOut.val : [];
            logError = logOut.ok ? undefined : formatApiError(logOut.err, "读取提交历史失败");
            hasMoreCommits = logOut.ok && hasMoreCommitPages(sub, commits.length, keepCount);
            refs = refsOut.ok ? refsOut.val : [];
            refsError = refsOut.ok ? undefined : formatApiError(refsOut.err, "读取分支失败");
            worktrees = wtOut.ok ? wtOut.val : [];
            wtError = wtOut.ok ? undefined : formatApiError(wtOut.err, "读取工作树失败");
            stashes = stashOut.ok ? stashOut.val : [];
            stashError = stashOut.ok ? undefined : formatApiError(stashOut.err, "读取 Stash 失败");
        }
        catch (err) {
            if (host.isStale(token, projectId))
                return "other";
            if (isNotGrantedError(err))
                return "unauthorized";
            host.setMode("error");
            overlayStage.replaceChildren(buildStateView({
                iconName: "alert", tone: "danger", title: "读取 Git 状态失败",
                desc: formatApiError(err, "请稍后重试。"),
                extra: [iconButton("refresh", "重试读取 Git 状态", () => void host.reloadProject(false))],
            }));
            return "other";
        }
        renderAll();
        return "ready";
    },
    onDefaultAfterLoad: async (_pid, keepSelection) => {
        if (!keepSelection || !detailOpen) {
            closeDetail();
            return;
        }
        if (selectedCommit)
            detailView.renderCommit(selectedCommit);
        else if (selectedDiff) {
            const kept = resolveSelectedDiffTarget(classified, selectedDiff);
            if (kept)
                await openDiff(kept, true);
            else
                closeDetail();
        }
    },
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "gitDiff") {
            selectedCommit = null;
            narrowCol = "local";
            syncNarrowTabs();
            const hit = pickGitDiffForPath(classified, ev.target.path);
            if (hit)
                await openDiff(hit, false);
            else {
                selectedDiff = null;
                changesView.setSelected(null);
                openDetail("right");
                detailView.renderNoChanges(ev.target.path);
            }
        }
        else if (ev.target.kind === "commit") {
            await openCommitByOid(ev.target.oid);
        }
    },
    onInvalidation: (projectId, notice) => {
        if (projectId !== host.currentProject || host.mode !== "ready")
            return;
        const plan = planGitInvalidation(notice, selectedDiff?.path ?? null);
        refreshCoalescer.schedule({ worktree: plan.reloadWorktree, shared: plan.reloadShared, diff: plan.reloadSelectedDiff });
    },
    readView: () => {
        if (host.mode !== "ready" || !host.currentProject)
            return null;
        const selection = currentSelectionText();
        return {
            page: "git", project: host.currentProject, projectName: host.projCtrl.nameOf(host.currentProject),
            ...(selectedDiff?.path ? { path: selectedDiff.path } : {}), ...(selection ? { selection } : {}),
        };
    },
});
// 窄屏（< 640px）顶部两段切换：本地 / 线上
const narrowSeg = el("div", "seg-bar narrow-seg");
narrowSeg.setAttribute("role", "tablist");
const makeColBtn = (col, label, ic) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-btn";
    b.setAttribute("role", "tab");
    const badge = el("span", "seg-count mono");
    badge.hidden = true;
    b.append(icon(ic, "ic-xs"), el("span", "", label), badge);
    b.addEventListener("click", () => { narrowCol = col; syncNarrowTabs(); syncLayout(); });
    return { btn: b, badge };
};
const tabLocal = makeColBtn("local", "本地", "git-diff");
const tabRemote = makeColBtn("remote", "线上", "cloud");
narrowSeg.append(tabLocal.btn, tabRemote.btn);
// 主双栏舞台：左「本地」| 右「线上」
const colsEl = el("div", "git-cols");
const localCol = el("section", "git-col git-col-local");
localCol.setAttribute("aria-label", "本地改动与分支");
const localHead = el("div", "col-head");
const localCountEl = el("span", "col-meta mono");
localHead.append(el("span", "col-title", "本地"), localCountEl);
const changesView = new ChangesListView((target) => {
    selectedCommit = null;
    historyView.setSelectedOid(null);
    void openDiff(target, false);
});
const localMetaEl = el("div", "local-meta");
localCol.append(localHead, changesView.rootEl, localMetaEl);
const remoteCol = el("section", "git-col git-col-remote");
remoteCol.setAttribute("aria-label", "线上与提交历史");
const remoteHead = el("div", "col-head");
const remoteNameEl = el("span", "col-meta mono");
remoteHead.append(el("span", "col-title", "线上"), remoteNameEl);
const remoteTopEl = el("div", "remote-top");
const historyHead = el("div", "group-head history-section-head");
const historyCountEl = el("span", "group-count mono");
const historyTitleLeft = el("span", "group-title-with-ic");
historyTitleLeft.append(icon("git-commit", "ic-xs"), el("span", "", "提交历史"));
historyHead.append(historyTitleLeft, historyCountEl);
const historyView = new HistoryListView((commit) => {
    selectedCommit = commit;
    selectedDiff = null;
    changesView.setSelected(null);
    historyView.setSelectedOid(commit.oid);
    openDetail("left");
    detailView.renderCommit(commit);
    host.pushViewNow();
}, () => void loadMoreCommits());
remoteCol.append(remoteHead, remoteTopEl, historyHead, historyView.rootEl);
colsEl.append(localCol, remoteCol);
const detailView = new GitDetailView(() => closeDetail(), (filePath) => {
    if (host.currentProject)
        void ctx.open({ kind: "file", project: host.currentProject, path: filePath }).catch(() => { });
});
topActions.append(refreshBtn);
topbar.append(host.projCtrl.wrapEl, topbarSep, branchSummaryEl, topActions);
stage.append(narrowSeg, colsEl, detailView.rootEl);
app.append(topbar, stage, overlayStage);
document.body.replaceChildren(app);
const onKeyDown = (ev) => { if (ev.key === "Escape" && detailOpen)
    closeDetail(); };
document.addEventListener("keydown", onKeyDown);
const stopBreakpoint = bindWidthBreakpoint(app, ctx, NARROW_BREAKPOINT, (narrow) => { isNarrow = narrow; syncLayout(); });
function openDetail(side) {
    detailOpen = true;
    detailSide = side;
    detailView.setOpen(true, side);
    syncLayout();
}
function closeDetail() {
    detailOpen = false;
    detailView.setOpen(false, detailSide);
    syncLayout();
}
function syncLayout() {
    app.classList.toggle("is-narrow", isNarrow);
    app.classList.toggle("is-detail", detailOpen);
    localCol.hidden = isNarrow && narrowCol !== "local";
    remoteCol.hidden = isNarrow && narrowCol !== "remote";
}
function syncNarrowTabs() {
    tabLocal.btn.classList.toggle("is-active", narrowCol === "local");
    tabLocal.btn.setAttribute("aria-selected", String(narrowCol === "local"));
    tabRemote.btn.classList.toggle("is-active", narrowCol === "remote");
    tabRemote.btn.setAttribute("aria-selected", String(narrowCol === "remote"));
    tabLocal.badge.textContent = String(classified.totalChanges);
    tabLocal.badge.hidden = classified.totalChanges === 0;
}
function renderAll() {
    renderBranchSummary(branchSummaryEl, branchInfo, repoInfo);
    syncNarrowTabs();
    localCountEl.textContent = classified.totalChanges > 0 ? `${classified.totalChanges} 处改动` : "无改动";
    remoteNameEl.textContent = describeUpstream(branchInfo).remoteName;
    changesView.update(classified, selectedDiff, true);
    renderLocalMeta(localMetaEl, {
        repo: repoInfo, refs, worktrees, stashes,
        ...(refsError ? { refsError } : {}), ...(wtError ? { wtError } : {}), ...(stashError ? { stashError } : {}),
    });
    renderRemoteTop(remoteTopEl, { isSubdir: Boolean(repoInfo?.subdir), branch: branchInfo, refs, ...(refsError ? { refsError } : {}) });
    historyCountEl.textContent = commits.length > 0 ? `最近 ${commits.length} 条` : "0";
    historyView.update({
        isSubdir: Boolean(repoInfo?.subdir), commits, selectedOid: selectedCommit?.oid ?? null,
        hasMore: hasMoreCommits, loadingMore: loadingMoreCommits, ...(logError ? { error: logError } : {}),
    });
}
async function openCommitByOid(oid) {
    const projectId = host.currentProject;
    if (!projectId)
        return;
    narrowCol = "remote";
    selectedDiff = null;
    changesView.setSelected(null);
    syncNarrowTabs();
    openDetail("left");
    let hit = findCommitByOid(commits, oid);
    if (!hit && !repoInfo?.subdir && hasMoreCommits) {
        for (let step = 0; step < COMMIT_SEARCH_MAX_BATCHES && hasMoreCommits && !hit; step++) {
            const batch = await ctx.git.log(projectId, { limit: COMMIT_SEARCH_BATCH, skip: commits.length }).catch(() => []);
            if (projectId !== host.currentProject)
                return;
            if (batch.length > 0)
                commits = [...commits, ...batch];
            hasMoreCommits = hasMoreCommitPages(false, batch.length, COMMIT_SEARCH_BATCH);
            hit = findCommitByOid(batch, oid);
        }
    }
    if (projectId !== host.currentProject)
        return;
    selectedCommit = hit ?? null;
    historyCountEl.textContent = commits.length > 0 ? `最近 ${commits.length} 条` : "0";
    historyView.update({
        isSubdir: Boolean(repoInfo?.subdir), commits, selectedOid: selectedCommit?.oid ?? null,
        hasMore: hasMoreCommits, loadingMore: loadingMoreCommits,
    });
    if (hit)
        detailView.renderCommit(hit);
    else
        detailView.renderCommitMissing(oid, Boolean(repoInfo?.subdir));
}
async function openDiff(target, preserveScroll) {
    const projectId = host.currentProject;
    if (!projectId)
        return;
    const token = ++diffToken;
    const same = selectedDiff?.path === target.path && selectedDiff?.section === target.section && selectedDiff?.origPath === target.origPath;
    selectedDiff = target;
    changesView.setSelected(selectedDiff);
    openDetail("right");
    if (!same)
        detailView.showTargetHeader(target);
    try {
        let parsed;
        let truncated = false;
        if (target.section === "untracked") {
            const textRes = await ctx.workspace.read(projectId, target.path);
            if (token !== diffToken || projectId !== host.currentProject)
                return;
            parsed = textRes.binary ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] } : buildUntrackedDiff(textRes.text);
            truncated = !textRes.binary && textRes.truncated;
        }
        else {
            const diffRes = await ctx.git.diff(projectId, target.path, { staged: target.section === "staged" });
            if (token !== diffToken || projectId !== host.currentProject)
                return;
            parsed = parseUnifiedDiff(diffRes.patch);
            truncated = diffRes.truncated;
            if (target.section === "unmerged" && parsed.empty) {
                const textRes = await ctx.workspace.read(projectId, target.path);
                if (token !== diffToken || projectId !== host.currentProject)
                    return;
                parsed = textRes.binary ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] } : buildConflictDiff(textRes.text);
                truncated = !textRes.binary && textRes.truncated;
            }
        }
        detailView.renderDiff(selectedDiff, parsed, truncated, same && preserveScroll);
        host.pushViewNow();
    }
    catch (err) {
        if (token !== diffToken || projectId !== host.currentProject)
            return;
        if (isNotGrantedError(err)) {
            host.showUnauthorized(projectId);
            return;
        }
        detailView.renderDiffError(target, formatApiError(err, "读取补丁时出错，请稍后重试。"));
    }
}
async function loadMoreCommits() {
    const projectId = host.currentProject;
    if (!projectId || repoInfo?.subdir || !hasMoreCommits)
        return;
    loadingMoreCommits = true;
    logError = undefined;
    historyView.update({ isSubdir: false, commits, selectedOid: selectedCommit?.oid ?? null, hasMore: hasMoreCommits, loadingMore: true });
    try {
        const page = await ctx.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: commits.length });
        if (projectId !== host.currentProject)
            return;
        commits = [...commits, ...page];
        hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
    }
    catch (err) {
        if (projectId === host.currentProject)
            logError = formatApiError(err, "加载更早提交失败");
    }
    finally {
        loadingMoreCommits = false;
        historyCountEl.textContent = commits.length > 0 ? `最近 ${commits.length} 条` : "0";
        historyView.update({
            isSubdir: Boolean(repoInfo?.subdir), commits, selectedOid: selectedCommit?.oid ?? null,
            hasMore: hasMoreCommits, loadingMore: false, ...(logError ? { error: logError } : {}),
        });
    }
}
const refreshCoalescer = new GitRefreshCoalescer(async (flags) => {
    const projectId = host.currentProject;
    if (!projectId || host.mode !== "ready")
        return;
    try {
        if (flags.worktree) {
            const [statusRes, stagedStat, unstagedStat] = await Promise.all([
                ctx.git.status(projectId),
                ctx.git.numstat(projectId, { staged: true }).catch(() => []),
                ctx.git.numstat(projectId, { staged: false }).catch(() => []),
            ]);
            if (projectId !== host.currentProject)
                return;
            lastStagedNumstat = stagedStat;
            lastUnstagedNumstat = unstagedStat;
            classified = classifyGitStatus(statusRes, { stagedNumstat: stagedStat, unstagedNumstat: unstagedStat });
            branchInfo = summarizeBranch(statusRes);
            void ctx.broadcast(GIT_STATUS_TOPIC, { project: projectId, status: statusRes }).catch(() => { });
        }
        if (flags.shared && !repoInfo?.subdir) {
            const keepCount = Math.max(LOG_PAGE_SIZE, commits.length);
            const [logOut, refsOut, wtOut, stashOut] = await Promise.all([
                wrapSettled(ctx.git.log(projectId, { limit: keepCount, skip: 0 })),
                wrapSettled(ctx.git.refs(projectId)),
                wrapSettled(ctx.git.worktrees(projectId)),
                wrapSettled(ctx.git.stashes(projectId)),
            ]);
            if (projectId !== host.currentProject)
                return;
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
        }
        renderAll();
        if (flags.diff && detailOpen && selectedDiff) {
            const still = resolveSelectedDiffTarget(classified, selectedDiff);
            if (still && still.path === selectedDiff.path && still.section === selectedDiff.section)
                await openDiff(still, true);
            else if (still)
                await openDiff(still, false);
            else
                closeDetail();
        }
    }
    catch (err) {
        if (projectId === host.currentProject && isNotGrantedError(err))
            host.showUnauthorized(projectId);
    }
});
const offGitStatus = ctx.onMessage(GIT_STATUS_TOPIC, (data) => {
    const parsed = parseGitStatusMessage(data);
    if (!parsed || parsed.project !== host.currentProject || host.mode !== "ready")
        return;
    classified = classifyGitStatus(parsed.status, { stagedNumstat: lastStagedNumstat, unstagedNumstat: lastUnstagedNumstat });
    branchInfo = summarizeBranch(parsed.status);
    renderAll();
});
ctx.onDispose?.(() => {
    refreshCoalescer.cancel();
    offGitStatus();
    document.removeEventListener("keydown", onKeyDown);
    host.dispose();
    changesView.dispose();
    historyView.dispose();
    detailView.dispose();
    stopBreakpoint();
});
syncNarrowTabs();
syncLayout();
await host.start();
