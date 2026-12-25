import { normalizeRelPath } from "./format.js";
export const MAX_PERSISTED_SESSIONS = 50;
export const MAX_RECENT_FILES = 8;
export const TREE_VIEW_STATE_KEY = "viewState.tree";
export const PREVIEW_VIEW_STATE_KEY = "viewState.preview";
export const GIT_VIEW_STATE_KEY = "viewState.git";
export const GIT_REF_EXPANDED_KEY = "gitRefExpandedByProject";
export const ACTIVE_FILE_TOPIC = "active-file";
export const ACTIVE_FILE_QUERY_TOPIC = "active-file-query";
export const REVEAL_DIR_TOPIC = "reveal-dir";
export const GIT_STATUS_TOPIC = "git-status";
/** 通用 LRU 桶读取（键 = 对话 ID 或项目 ID）。 */
export function readLruEntry(raw, key, parse) {
    if (!raw || typeof raw !== "object" || !key)
        return undefined;
    const slot = raw[key];
    if (!slot || typeof slot !== "object")
        return undefined;
    const rec = slot;
    return parse(rec.data);
}
/** 通用 LRU 桶写入并按 updatedAt 淘汰最旧项，保证最多保留 limit 条记录。 */
export function writeLruEntry(raw, key, data, parse, nowMs = Date.now(), limit = MAX_PERSISTED_SESSIONS) {
    const entries = [];
    if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
            if (!k || k === key || k === "__proto__" || !v || typeof v !== "object")
                continue;
            const rec = v;
            const ts = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
            entries.push([k, { updatedAt: ts, data: parse(rec.data) }]);
        }
    }
    if (key !== "__proto__")
        entries.push([key, { updatedAt: nowMs, data }]);
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    const out = {};
    for (const [k, v] of entries.slice(0, Math.max(1, limit)))
        out[k] = v;
    return out;
}
/** 存盘的一条路径、引用名最长多少：再长的不存（50 个对话 × 几百条，攒多了会顶到插件数据的配额） */
const MAX_STORED_STRING = 1024;
const cleanStrList = (v, max) => Array.isArray(v)
    ? v.filter((x) => typeof x === "string" && x.length > 0 && x.length <= MAX_STORED_STRING).slice(0, max)
    : [];
const cleanNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
const cleanStr = (v) => typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
export function parseTreeSessionState(raw) {
    if (!raw || typeof raw !== "object")
        return { expanded: [], scrollTop: 0 };
    const o = raw;
    const selectedPath = cleanStr(o.selectedPath);
    return {
        expanded: cleanStrList(o.expanded, 200),
        scrollTop: cleanNum(o.scrollTop) ?? 0,
        ...(selectedPath ? { selectedPath } : {}),
    };
}
export function parsePreviewSessionState(raw) {
    if (!raw || typeof raw !== "object") {
        return { tab: "content", mdMode: "rendered", scrollTop: 0, recentFiles: [] };
    }
    const o = raw;
    const filePath = cleanStr(o.filePath);
    const rawCommit = cleanStr(o.commitOid);
    const commitOid = rawCommit && /^[0-9a-f]{7,64}$/.test(rawCommit) ? rawCommit : undefined;
    const tab = o.tab === "diff" ? "diff" : o.tab === "commit-file" && commitOid ? "commit-file" : "content";
    return {
        ...(filePath ? { filePath } : {}),
        tab,
        ...(tab === "commit-file" && commitOid ? { commitOid } : {}),
        mdMode: o.mdMode === "source" ? "source" : "rendered",
        scrollTop: cleanNum(o.scrollTop) ?? 0,
        recentFiles: cleanStrList(o.recentFiles, MAX_RECENT_FILES),
    };
}
/** 把新访问的文件推到最近列表头部并去重，最多保留 MAX_RECENT_FILES 条。 */
export function pushRecentFile(list, rawPath) {
    const clean = normalizeRelPath(rawPath);
    if (!clean)
        return [...list].slice(0, MAX_RECENT_FILES);
    return [clean, ...list.filter((p) => p !== clean)].slice(0, MAX_RECENT_FILES);
}
export function parseGitSessionState(raw) {
    if (!raw || typeof raw !== "object") {
        return { tab: "changes", narrowTab: "changes", changesScrollTop: 0, historyScrollTop: 0, refsScrollTop: 0 };
    }
    const o = raw;
    const selectedCommitOid = cleanStr(o.selectedCommitOid);
    const viewingRef = cleanStr(o.viewingRef);
    const viewingKind = o.viewingKind === "worktree" ? "worktree" : o.viewingKind === "branch" ? "branch" : undefined;
    const viewingRemote = typeof o.viewingRemote === "boolean" ? o.viewingRemote : undefined;
    return {
        tab: o.tab === "history" ? "history" : "changes",
        narrowTab: o.narrowTab === "history" || o.narrowTab === "refs" ? o.narrowTab : "changes",
        ...(selectedCommitOid ? { selectedCommitOid } : {}),
        ...(viewingRef ? { viewingRef } : {}),
        ...(viewingRef && viewingKind ? { viewingKind } : {}),
        ...(viewingRef && viewingRemote !== undefined ? { viewingRemote } : {}),
        changesScrollTop: cleanNum(o.changesScrollTop) ?? 0,
        historyScrollTop: cleanNum(o.historyScrollTop) ?? 0,
        refsScrollTop: cleanNum(o.refsScrollTop) ?? 0,
    };
}
export function parseRefExpandedList(raw) {
    return cleanStrList(raw, 400);
}
export function parseActiveFileMessage(raw, mySession) {
    if (!raw || typeof raw !== "object")
        return null;
    const o = raw;
    if (o.session !== mySession || typeof o.project !== "string" || !o.project)
        return null;
    const path = o.path === null ? null : typeof o.path === "string" && o.path ? normalizeRelPath(o.path) : undefined;
    if (path === undefined)
        return null;
    const source = o.source === "user" || o.source === "agent" || o.source === "follow" ? o.source : undefined;
    return { session: mySession, project: o.project, path, ...(source ? { source } : {}) };
}
export function parseRevealDirMessage(raw, mySession) {
    if (!raw || typeof raw !== "object")
        return null;
    const o = raw;
    if (o.session !== mySession || typeof o.project !== "string" || !o.project || typeof o.path !== "string")
        return null;
    return { session: mySession, project: o.project, path: normalizeRelPath(o.path) };
}
const STATUS_KINDS = new Set(["changed", "renamed", "unmerged", "untracked", "ignored"]);
function isStatusFile(raw) {
    if (!raw || typeof raw !== "object")
        return false;
    const f = raw;
    return (typeof f.path === "string" && f.path.length > 0 && typeof f.x === "string" && typeof f.y === "string" &&
        typeof f.kind === "string" && STATUS_KINDS.has(f.kind) && (f.origPath === undefined || typeof f.origPath === "string"));
}
/**
 * 别的视图广播来的 git 状态。发的可能是热更新前还开着的旧版页面，字段对不上：
 * 分支的每一项按类型取，文件一条一条看，不合格的丢掉（以前只看了外壳，里面混进一条没有 path 的，
 * 归类时对 undefined 调 replace 直接抛错，这个视图的状态刷新就断了）。
 */
export function parseSessionGitStatus(raw, mySession, myProject) {
    if (!raw || typeof raw !== "object")
        return null;
    const o = raw;
    if (o.session !== mySession || o.project !== myProject || !o.status || typeof o.status !== "object")
        return null;
    const st = o.status;
    if (!st.branch || typeof st.branch !== "object" || !Array.isArray(st.files))
        return null;
    const b = st.branch;
    const text = (v) => (typeof v === "string" && v ? v : undefined);
    const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
    const [oid, head, upstream, ahead, behind] = [text(b.oid), text(b.head), text(b.upstream), count(b.ahead), count(b.behind)];
    // 都合格就原样用（十万条未跟踪文件时不白拷一份），有不合格的才滤
    const files = st.files.every(isStatusFile) ? st.files : st.files.filter(isStatusFile);
    return {
        session: mySession,
        project: myProject,
        status: {
            branch: {
                ...(oid ? { oid } : {}), ...(head ? { head } : {}), ...(upstream ? { upstream } : {}),
                ...(ahead !== undefined ? { ahead } : {}), ...(behind !== undefined ? { behind } : {}),
            },
            files,
        },
    };
}
