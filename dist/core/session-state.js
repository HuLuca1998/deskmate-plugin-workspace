import { normalizeRelPath } from "./format.js";
export const MAX_PERSISTED_SESSIONS = 50;
export const MAX_RECENT_FILES = 8;
export const TREE_VIEW_STATE_KEY = "viewState:tree";
export const PREVIEW_VIEW_STATE_KEY = "viewState:preview";
export const GIT_VIEW_STATE_KEY = "viewState:git";
export const GIT_REF_EXPANDED_KEY = "gitRefExpandedByProject";
export const ACTIVE_FILE_TOPIC = "active-file";
export const ACTIVE_FILE_QUERY_TOPIC = "active-file-query";
export const REVEAL_DIR_TOPIC = "reveal-dir";
export const GIT_STATUS_TOPIC = "git-status";
export const VIEW_REPORT_TOPIC = "view";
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
            if (!k || k === key || !v || typeof v !== "object")
                continue;
            const rec = v;
            const ts = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
            entries.push([k, { updatedAt: ts, data: parse(rec.data) }]);
        }
    }
    entries.push([key, { updatedAt: nowMs, data }]);
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    const out = {};
    for (const [k, v] of entries.slice(0, Math.max(1, limit)))
        out[k] = v;
    return out;
}
const cleanStrList = (v, max) => Array.isArray(v)
    ? v.filter((x) => typeof x === "string" && x.length > 0).slice(0, max)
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
    const commitOid = rawCommit && /^[0-9a-f]{7,40}$/.test(rawCommit) ? rawCommit : undefined;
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
export function parseSessionGitStatus(raw, mySession, myProject) {
    if (!raw || typeof raw !== "object")
        return null;
    const o = raw;
    if (o.session !== mySession || o.project !== myProject || !o.status || typeof o.status !== "object")
        return null;
    const st = o.status;
    if (!st.branch || typeof st.branch !== "object" || !Array.isArray(st.files))
        return null;
    return { session: mySession, project: myProject, status: st };
}
