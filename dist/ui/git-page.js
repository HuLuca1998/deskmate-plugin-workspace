import { buildUntrackedDiff, parseUnifiedDiff } from "../core/diff.js";
import { classifyGitStatus, summarizeBranch, } from "../core/git-status.js";
import { hasMoreCommitPages, planGitInvalidation, resolveSelectedDiffTarget, shouldStartWatch, } from "../core/git-view.js";
import { connect, isNotGitRepoError, isNotGrantedError, } from "../sdk/deskmate.js";
import { GitDetailView } from "./git-detail.js";
import { renderBranchSummary, renderChangesList, renderHistoryList, renderRefsList, } from "./git-lists.js";
import { el, icon, iconButton } from "./icons.js";
import { buildAuthGate, buildEmptyCard, ProjectController } from "./project-bar.js";
const NARROW_BREAKPOINT = 680;
const LOG_PAGE_SIZE = 30;
const ctx = await connect();
let mode = "loading";
let currentProject = null;
let repoInfo = null;
let classified = classifyGitStatus(null);
let branchInfo = summarizeBranch(null);
let commits = [];
let hasMoreCommits = true;
let loadingMoreCommits = false;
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
let unwatch = null;
let watchedProject = null;
let loadToken = 0;
let diffToken = 0;
// —— 顶层 DOM 骨架 ——
const app = el("div", "app-shell");
const topbar = el("header", "topbar git-topbar");
const branchSummaryEl = el("div", "branch-summary");
const topActions = el("div", "topbar-actions");
const refreshBtn = iconButton("refresh", "刷新 Git 状态、历史与分支", () => {
    if (currentProject)
        void loadGitProject(currentProject, true);
});
const projCtrl = new ProjectController(ctx, (nextId) => {
    void switchProject(nextId);
});
const topbarSep = el("span", "topbar-sep");
topActions.append(refreshBtn);
topbar.append(projCtrl.wrapEl, topbarSep, branchSummaryEl, topActions);
const stage = el("main", "git-stage");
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
    b.addEventListener("click", () => {
        activeTab = tab;
        narrowShowDetail = false;
        syncTabs();
        renderLeftContent();
    });
    return { btn: b, badge };
};
const tabChanges = makeTabBtn("changes", "改动", "git-diff");
const tabHistory = makeTabBtn("history", "历史", "git-commit");
const tabRefs = makeTabBtn("refs", "分支", "git-branch");
segBar.append(tabChanges.btn, tabHistory.btn, tabRefs.btn);
const leftBody = el("div", "git-left-body");
leftPane.append(segBar, leftBody);
const detailView = new GitDetailView(() => {
    narrowShowDetail = false;
    syncLayout();
});
stage.append(leftPane, detailView.rootEl);
const overlayStage = el("div", "overlay-stage");
overlayStage.hidden = true;
app.append(topbar, stage, overlayStage);
document.body.replaceChildren(app);
// —— 响应式布局 ——
const syncWidth = (width) => {
    const next = width < NARROW_BREAKPOINT;
    if (next !== isNarrow) {
        isNarrow = next;
        if (!isNarrow)
            narrowShowDetail = false;
        syncLayout();
    }
};
const resizeObs = new ResizeObserver((entries) => {
    syncWidth(entries[0]?.contentRect.width ?? window.innerWidth);
});
resizeObs.observe(app);
ctx.ui.onFrame((f) => syncWidth(f.width));
function syncLayout() {
    app.classList.toggle("is-narrow", isNarrow);
    app.classList.toggle("is-detail", isNarrow && narrowShowDetail);
}
function syncTabs() {
    const map = [
        ["changes", tabChanges.btn],
        ["history", tabHistory.btn],
        ["refs", tabRefs.btn],
    ];
    for (const [id, btn] of map) {
        const on = id === activeTab;
        btn.classList.toggle("is-active", on);
        btn.setAttribute("aria-selected", String(on));
    }
    tabChanges.badge.textContent = String(classified.totalChanges);
    tabChanges.badge.hidden = classified.totalChanges === 0;
}
function setMode(next) {
    mode = next;
    const ready = next === "ready";
    stage.hidden = !ready;
    overlayStage.hidden = ready;
    topbarSep.hidden = !ready;
    branchSummaryEl.hidden = !ready;
}
// —— 左侧内容分发 ——
function renderLeftContent() {
    if (activeTab === "changes") {
        renderChangesList(leftBody, classified, selectedDiff, (target) => {
            selectedCommit = null;
            void openDiff(target);
            if (isNarrow) {
                narrowShowDetail = true;
                syncLayout();
            }
        });
    }
    else if (activeTab === "history") {
        renderHistoryList(leftBody, {
            isSubdir: Boolean(repoInfo?.subdir),
            commits,
            selectedOid: selectedCommit?.oid ?? null,
            hasMore: hasMoreCommits,
            loadingMore: loadingMoreCommits,
            onSelectCommit: (commit) => {
                selectedCommit = commit;
                renderLeftContent();
                detailView.renderCommit(commit);
                if (isNarrow) {
                    narrowShowDetail = true;
                    syncLayout();
                }
            },
            onLoadMore: () => {
                void loadMoreCommits();
            },
        });
    }
    else {
        renderRefsList(leftBody, {
            isSubdir: Boolean(repoInfo?.subdir),
            refs,
            worktrees,
            stashes,
        });
    }
}
// —— 右侧 Diff 读取 ——
async function openDiff(target) {
    if (!currentProject)
        return;
    const projectId = currentProject;
    const token = ++diffToken;
    const sameTarget = selectedDiff?.path === target.path &&
        selectedDiff?.section === target.section &&
        selectedDiff?.origPath === target.origPath;
    selectedDiff = target;
    if (activeTab === "changes")
        renderLeftContent();
    if (!sameTarget)
        detailView.showTargetHeader(target);
    try {
        let parsed;
        let truncated = false;
        if (target.section === "untracked") {
            const textRes = await ctx.workspace.read(projectId, target.path);
            if (token !== diffToken || projectId !== currentProject)
                return;
            if (textRes.binary) {
                parsed = { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] };
            }
            else {
                parsed = buildUntrackedDiff(textRes.text);
                truncated = textRes.truncated;
            }
        }
        else {
            const diffRes = await ctx.git.diff(projectId, target.path, {
                staged: target.section === "staged",
            });
            if (token !== diffToken || projectId !== currentProject)
                return;
            parsed = parseUnifiedDiff(diffRes.patch);
            truncated = diffRes.truncated;
        }
        currentParsedDiff = parsed;
        currentDiffTruncated = truncated;
        detailView.renderDiff(selectedDiff, currentParsedDiff, currentDiffTruncated);
    }
    catch (err) {
        if (token !== diffToken || projectId !== currentProject)
            return;
        if (isNotGrantedError(err)) {
            showUnauthorized(projectId);
            return;
        }
        detailView.renderDiffError(target, err instanceof Error ? err.message : "读取补丁时出错");
    }
}
// —— 数据加载、分页与监听 ——
async function loadMoreCommits() {
    if (!currentProject || repoInfo?.subdir || !hasMoreCommits)
        return;
    const projectId = currentProject;
    loadingMoreCommits = true;
    renderLeftContent();
    try {
        const page = await ctx.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: commits.length });
        if (projectId !== currentProject)
            return;
        commits = [...commits, ...page];
        hasMoreCommits = hasMoreCommitPages(false, page.length, LOG_PAGE_SIZE);
    }
    catch {
        hasMoreCommits = false;
    }
    finally {
        loadingMoreCommits = false;
        if (activeTab === "history")
            renderLeftContent();
    }
}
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
    const plan = planGitInvalidation(notice, selectedDiff?.path ?? null);
    if (plan.reloadGit) {
        await loadGitProject(projectId, true);
    }
    else if (plan.reloadSelectedDiff && selectedDiff) {
        await openDiff(selectedDiff);
    }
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
                await loadGitProject(projectId, false);
            }
            return granted;
        },
    }));
}
async function loadGitProject(projectId, keepSelection) {
    const token = ++loadToken;
    if (!keepSelection) {
        selectedDiff = null;
        selectedCommit = null;
        currentParsedDiff = null;
        commits = [];
        hasMoreCommits = true;
        setMode("loading");
        overlayStage.replaceChildren(el("div", "state-center muted", "正在读取 Git 信息…"));
    }
    try {
        repoInfo = await ctx.git.repo(projectId);
        if (token !== loadToken || projectId !== currentProject)
            return;
    }
    catch (err) {
        if (token !== loadToken || projectId !== currentProject)
            return;
        if (isNotGrantedError(err)) {
            showUnauthorized(projectId);
            return;
        }
        if (isNotGitRepoError(err)) {
            stopWatch();
            setMode("not-repo");
            overlayStage.replaceChildren(buildEmptyCard({
                iconName: "git-branch",
                title: "当前项目不是 Git 仓库",
                desc: "该目录不在任何 Git 工作树中，无法读取分支、改动与提交历史。",
            }));
            return;
        }
        setMode("not-repo");
        overlayStage.replaceChildren(buildEmptyCard({
            iconName: "alert",
            title: "读取 Git 信息失败",
            desc: err instanceof Error ? err.message : "请稍后重试。",
        }));
        return;
    }
    try {
        const [statusRes, stagedStat, unstagedStat, logRes, refsRes, wtRes, stashRes] = await Promise.all([
            ctx.git.status(projectId),
            ctx.git.numstat(projectId, { staged: true }).catch(() => []),
            ctx.git.numstat(projectId, { staged: false }).catch(() => []),
            repoInfo.subdir
                ? Promise.resolve([])
                : ctx.git.log(projectId, { limit: LOG_PAGE_SIZE, skip: 0 }).catch(() => []),
            repoInfo.subdir ? Promise.resolve([]) : ctx.git.refs(projectId).catch(() => []),
            repoInfo.subdir ? Promise.resolve([]) : ctx.git.worktrees(projectId).catch(() => []),
            repoInfo.subdir ? Promise.resolve([]) : ctx.git.stashes(projectId).catch(() => []),
        ]);
        if (token !== loadToken || projectId !== currentProject)
            return;
        classified = classifyGitStatus(statusRes, {
            stagedNumstat: stagedStat,
            unstagedNumstat: unstagedStat,
        });
        branchInfo = summarizeBranch(statusRes);
        commits = logRes;
        hasMoreCommits = hasMoreCommitPages(repoInfo.subdir, logRes.length, LOG_PAGE_SIZE);
        refs = refsRes;
        worktrees = wtRes;
        stashes = stashRes;
    }
    catch (err) {
        if (token !== loadToken || projectId !== currentProject)
            return;
        if (isNotGrantedError(err)) {
            showUnauthorized(projectId);
            return;
        }
        return;
    }
    setMode("ready");
    renderBranchSummary(branchSummaryEl, branchInfo, repoInfo);
    syncTabs();
    renderLeftContent();
    startWatch(projectId);
    const pick = resolveSelectedDiffTarget(classified, selectedDiff);
    if (selectedCommit && activeTab === "history") {
        detailView.renderCommit(selectedCommit);
    }
    else if (pick) {
        await openDiff(pick);
    }
    else {
        selectedDiff = null;
        currentParsedDiff = null;
        detailView.renderDiff(null, null, false);
    }
}
async function switchProject(projectId) {
    currentProject = projectId;
    stopWatch();
    if (!projectId) {
        setMode("empty-projects");
        overlayStage.replaceChildren(buildEmptyCard({
            iconName: "git-branch",
            title: "还没有打开的项目",
            desc: "在 Deskmate 中打开一个 Git 项目后，即可在这里查看分支、改动与提交历史。",
        }));
        return;
    }
    await loadGitProject(projectId, false);
}
ctx.ui.onVisibility((vis) => {
    if (!currentProject || mode !== "ready")
        return;
    if (!vis) {
        stopWatch();
    }
    else {
        startWatch(currentProject);
        void loadGitProject(currentProject, true);
    }
});
ctx.onDispose?.(() => {
    stopWatch();
    detailView.dispose();
    resizeObs.disconnect();
});
syncLayout();
syncTabs();
const initialProject = await projCtrl.init();
await switchProject(initialProject);
