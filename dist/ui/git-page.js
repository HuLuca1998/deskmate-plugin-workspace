import { buildConflictDiff, buildUntrackedDiff, parseUnifiedDiff } from "../core/diff.js";
import { formatApiError, shortOid } from "../core/format.js";
import { classifyGitStatus, GIT_STATUS_TOPIC, parseGitStatusMessage, summarizeBranch } from "../core/git-status.js";
import { GitRefreshCoalescer, hasMoreCommitPages, planGitInvalidation, resolveSelectedDiffTarget } from "../core/git-view.js";
import { findCommitByOid, pickGitDiffForPath } from "../core/open-follow.js";
import { connect, isNotGitRepoError, isNotGrantedError, } from "../sdk/deskmate.js";
import { GitDetailView } from "./git-detail.js";
import { ChangesListView, HistoryListView, renderBranchSummary, renderRefsList } from "./git-lists.js";
import { el, icon, iconButton } from "./icons.js";
import { bindWidthBreakpoint, currentSelectionText, WorkspacePageHost } from "./page-runtime.js";
import { buildStateView } from "./project-bar.js";
/** 与文件页和设计稿 E 对齐：≥ 640px 双栏并行，< 640px 单栏列表/详情切换。 */
const NARROW_BREAKPOINT = 640;
const LOG_PAGE_SIZE = 30;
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
let activeTab = "changes";
let isNarrow = window.innerWidth < NARROW_BREAKPOINT;
let narrowShowDetail = false;
let selectedDiff = null;
let selectedCommit = null;
let currentParsedDiff = null;
let currentDiffTruncated = false;
let diffToken = 0;
let lastStagedNumstat = [];
let lastUnstagedNumstat = [];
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
    loadProject: async (projectId, keepSelection, token) => {
        if (!keepSelection) {
            selectedDiff = null;
            selectedCommit = null;
            currentParsedDiff = null;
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
            const [statusRes, stagedStat, unstagedStat, logOut, refsOut, wtOut, stashOut] = await Promise.all([
                ctx.git.status(projectId),
                ctx.git.numstat(projectId, { staged: true }).catch(() => []),
                ctx.git.numstat(projectId, { staged: false }).catch(() => []),
                repoInfo.subdir ? Promise.resolve({ ok: true, val: [] }) : ctx.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: 0 }).then((val) => ({ ok: true, val }), (e) => ({ ok: false, err: e })),
                repoInfo.subdir ? Promise.resolve({ ok: true, val: [] }) : ctx.git.refs(projectId).then((val) => ({ ok: true, val }), (e) => ({ ok: false, err: e })),
                repoInfo.subdir ? Promise.resolve({ ok: true, val: [] }) : ctx.git.worktrees(projectId).then((val) => ({ ok: true, val }), (e) => ({ ok: false, err: e })),
                repoInfo.subdir ? Promise.resolve({ ok: true, val: [] }) : ctx.git.stashes(projectId).then((val) => ({ ok: true, val }), (e) => ({ ok: false, err: e })),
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
            hasMoreCommits = logOut.ok && hasMoreCommitPages(repoInfo.subdir, commits.length, LOG_PAGE_SIZE);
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
        renderBranchSummary(branchSummaryEl, branchInfo, repoInfo);
        syncTabs();
        renderLeftContent();
        return "ready";
    },
    onDefaultAfterLoad: async () => {
        const pick = resolveSelectedDiffTarget(classified, selectedDiff);
        if (selectedCommit && activeTab === "history")
            detailView.renderCommit(selectedCommit);
        else if (pick)
            await openDiff(pick);
        else {
            selectedDiff = null;
            currentParsedDiff = null;
            detailView.renderDiff(null, null, false);
        }
    },
    onExecuteOpen: async (ev) => {
        if (ev.target.kind === "gitDiff") {
            activeTab = "changes";
            selectedCommit = null;
            syncTabs();
            if (isNarrow) {
                narrowShowDetail = true;
                syncLayout();
            }
            const hit = pickGitDiffForPath(classified, ev.target.path);
            if (hit)
                await openDiff(hit);
            else {
                selectedDiff = null;
                currentParsedDiff = null;
                renderLeftContent();
                detailView.renderNoChanges(ev.target.path);
            }
        }
        else if (ev.target.kind === "commit") {
            await openCommitByOid(ev.target.oid);
        }
    },
    onInvalidation: (projectId, notice) => handleInvalidation(projectId, notice),
    onProjectReset: () => refreshCoalescer.cancel(),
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
const leftPane = el("section", "git-left");
leftPane.setAttribute("aria-label", "Git 列表");
const segBar = el("div", "seg-bar");
segBar.setAttribute("role", "tablist");
const makeTabBtn = (tab, label, iconName) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-btn";
    b.setAttribute("role", "tab");
    const badge = el("span", "seg-count mono");
    badge.hidden = true;
    b.append(icon(iconName, "ic-xs"), el("span", "", label), badge);
    b.addEventListener("click", () => { activeTab = tab; narrowShowDetail = false; syncTabs(); syncLayout(); renderLeftContent(); });
    return { btn: b, badge };
};
const tabChanges = makeTabBtn("changes", "改动", "git-diff");
const tabHistory = makeTabBtn("history", "历史", "git-commit");
const tabRefs = makeTabBtn("refs", "分支", "git-branch");
segBar.append(tabChanges.btn, tabHistory.btn, tabRefs.btn);
const leftBody = el("div", "git-left-body");
const refsBody = el("div", "git-refs-body");
const changesView = new ChangesListView((target) => {
    selectedCommit = null;
    void openDiff(target);
    if (isNarrow) {
        narrowShowDetail = true;
        syncLayout();
    }
});
const historyView = new HistoryListView((commit) => {
    selectedCommit = commit;
    selectedDiff = null;
    historyView.setSelectedOid(commit.oid);
    detailView.renderCommit(commit);
    host.pushViewNow();
    if (isNarrow) {
        narrowShowDetail = true;
        syncLayout();
    }
}, () => void loadMoreCommits());
leftBody.append(changesView.rootEl, historyView.rootEl, refsBody);
leftPane.append(segBar, leftBody);
const detailView = new GitDetailView(() => { narrowShowDetail = false; syncLayout(); });
topActions.append(refreshBtn);
topbar.append(host.projCtrl.wrapEl, topbarSep, branchSummaryEl, topActions);
stage.append(leftPane, detailView.rootEl);
app.append(topbar, stage, overlayStage);
document.body.replaceChildren(app);
const stopBreakpoint = bindWidthBreakpoint(app, ctx, NARROW_BREAKPOINT, (narrow) => {
    isNarrow = narrow;
    if (!isNarrow)
        narrowShowDetail = false;
    syncLayout();
});
function syncLayout() {
    app.classList.toggle("is-narrow", isNarrow);
    app.classList.toggle("is-detail", isNarrow && narrowShowDetail);
}
function syncTabs() {
    for (const [id, btn] of [["changes", tabChanges.btn], ["history", tabHistory.btn], ["refs", tabRefs.btn]]) {
        const on = id === activeTab;
        btn.classList.toggle("is-active", on);
        btn.setAttribute("aria-selected", String(on));
    }
    tabChanges.badge.textContent = String(classified.totalChanges);
    tabChanges.badge.hidden = classified.totalChanges === 0;
}
function renderLeftContent() {
    changesView.rootEl.hidden = activeTab !== "changes";
    historyView.rootEl.hidden = activeTab !== "history";
    refsBody.hidden = activeTab !== "refs";
    if (activeTab === "changes") {
        changesView.update(classified, selectedDiff, true);
    }
    else if (activeTab === "history") {
        historyView.update({
            isSubdir: Boolean(repoInfo?.subdir), commits, selectedOid: selectedCommit?.oid ?? null,
            hasMore: hasMoreCommits, loadingMore: loadingMoreCommits, ...(logError ? { error: logError } : {}),
        });
    }
    else {
        renderRefsList(refsBody, {
            isSubdir: Boolean(repoInfo?.subdir), refs, worktrees, stashes,
            ...(refsError ? { refsError } : {}), ...(wtError ? { wtError } : {}), ...(stashError ? { stashError } : {}),
        });
    }
}
async function openCommitByOid(oid) {
    const projectId = host.currentProject;
    if (!projectId)
        return;
    activeTab = "history";
    selectedDiff = null;
    syncTabs();
    if (isNarrow) {
        narrowShowDetail = true;
        syncLayout();
    }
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
    renderLeftContent();
    if (hit)
        detailView.renderCommit(hit);
    else
        detailView.renderCommitMissing(oid, Boolean(repoInfo?.subdir));
}
async function openDiff(target, preserveScroll = false) {
    const projectId = host.currentProject;
    if (!projectId)
        return;
    const token = ++diffToken;
    const same = selectedDiff?.path === target.path && selectedDiff?.section === target.section && selectedDiff?.origPath === target.origPath;
    selectedDiff = target;
    changesView.setSelected(selectedDiff);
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
            // 合并冲突文件若 diff 为空，直接读取工作区文件并标出冲突标记
            if (target.section === "unmerged" && parsed.empty) {
                const textRes = await ctx.workspace.read(projectId, target.path);
                if (token !== diffToken || projectId !== host.currentProject)
                    return;
                parsed = textRes.binary ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] } : buildConflictDiff(textRes.text);
                truncated = !textRes.binary && textRes.truncated;
            }
        }
        currentParsedDiff = parsed;
        currentDiffTruncated = truncated;
        detailView.renderDiff(selectedDiff, currentParsedDiff, currentDiffTruncated, same && preserveScroll);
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
    renderLeftContent();
    try {
        const page = await ctx.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: commits.length });
        if (projectId !== host.currentProject)
            return;
        commits = [...commits, ...page];
        hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
    }
    catch (err) {
        if (projectId === host.currentProject)
            logError = formatApiError(err, "加载更多提交失败");
    }
    finally {
        loadingMoreCommits = false;
        if (activeTab === "history")
            renderLeftContent();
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
            renderBranchSummary(branchSummaryEl, branchInfo, repoInfo);
            syncTabs();
            if (activeTab === "changes")
                changesView.update(classified, selectedDiff, true);
        }
        if (flags.shared && !repoInfo?.subdir) {
            const keepCount = Math.max(LOG_PAGE_SIZE, commits.length);
            const [logRes, refsRes, wtRes, stashRes] = await Promise.all([
                ctx.git.log(projectId, { limit: keepCount, skip: 0 }),
                ctx.git.refs(projectId),
                ctx.git.worktrees(projectId),
                ctx.git.stashes(projectId),
            ]);
            if (projectId !== host.currentProject)
                return;
            commits = logRes;
            hasMoreCommits = hasMoreCommitPages(false, logRes.length, keepCount);
            refs = refsRes;
            worktrees = wtRes;
            stashes = stashRes;
            if (activeTab !== "changes")
                renderLeftContent();
        }
        if (flags.diff && selectedDiff) {
            const still = resolveSelectedDiffTarget(classified, selectedDiff);
            if (still && still.path === selectedDiff.path && still.section === selectedDiff.section) {
                await openDiff(still, true);
            }
            else if (still) {
                await openDiff(still, false);
            }
            else {
                selectedDiff = null;
                currentParsedDiff = null;
                detailView.renderDiff(null, null, false);
            }
        }
    }
    catch (err) {
        if (projectId === host.currentProject && isNotGrantedError(err))
            host.showUnauthorized(projectId);
    }
});
function handleInvalidation(projectId, notice) {
    if (projectId !== host.currentProject || host.mode !== "ready")
        return;
    const plan = planGitInvalidation(notice, selectedDiff?.path ?? null);
    refreshCoalescer.schedule({ worktree: plan.reloadWorktree, shared: plan.reloadShared, diff: plan.reloadSelectedDiff });
}
const offGitStatus = ctx.onMessage(GIT_STATUS_TOPIC, (data) => {
    const parsed = parseGitStatusMessage(data);
    if (!parsed || parsed.project !== host.currentProject || host.mode !== "ready")
        return;
    classified = classifyGitStatus(parsed.status, { stagedNumstat: lastStagedNumstat, unstagedNumstat: lastUnstagedNumstat });
    branchInfo = summarizeBranch(parsed.status);
    renderBranchSummary(branchSummaryEl, branchInfo, repoInfo);
    syncTabs();
    if (activeTab === "changes")
        changesView.update(classified, selectedDiff, true);
});
ctx.onDispose?.(() => { refreshCoalescer.cancel(); offGitStatus(); host.dispose(); changesView.dispose(); historyView.dispose(); detailView.dispose(); stopBreakpoint(); });
syncLayout();
syncTabs();
await host.start();
