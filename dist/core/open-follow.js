/** 「打开」队列、跟随状态机、行定位与 Git 目标解析纯逻辑（无 DOM 依赖）。 */
                                                                     
import { normalizeRelPath } from "./format.js";
                                                                       
                                                        

export const FOLLOW_ENABLED_KEY = "followEnabled";

                                                                  
                                                       

export const readFollowEnabled = (raw         )          => (typeof raw === "boolean" ? raw : true);
export const followVisualMode = (s             )                   =>
  !s.enabled ? "off" : s.paused ? "paused" : "on";

/** 点击跟随按钮：暂停态→恢复；开启态→关闭；关闭态→开启。 */
export function toggleFollowState(state             )                                                        {
  if (state.enabled && state.paused) return { next: { enabled: true, paused: false }, persistEnabled: null };
  const enabled = !state.enabled;
  return { next: { enabled, paused: false }, persistEnabled: enabled };
}

/** 主人手动浏览后自动暂停跟随；已关闭或已暂停时无变化。 */
export const pauseFollowOnInteraction = (s             )              =>
  s.enabled && !s.paused ? { enabled: true, paused: true } : s;

/** user/agent 始终执行且不受暂停影响；follow 仅开启且未暂停时生效。 */
export const shouldAcceptOpen = (event           , follow             )          =>
  event.source !== "follow" || (follow.enabled && !follow.paused);

/** 加载期或未授权期暂存打开事件，连续到来只保留最后一个。 */
export class OpenQueue {
          pending                   = null;
  enqueue(event           )       { this.pending = event; }
  peek()                   { return this.pending; }
  take()                   { const cur = this.pending; this.pending = null; return cur; }
  clear()       { this.pending = null; }
}

/** 返回路径的全部祖先目录（从根 "" 到直接父目录）。 */
export function ancestorDirs(relPath        )           {
  const clean = normalizeRelPath(relPath);
  if (!clean) return [""];
  const parts = clean.split("/");
  const out = [""];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
    out.push(acc);
  }
  return out;
}

/** 文件不存在时找出最近的存在祖先目录，兜底返回 ""。 */
export function nearestExistingDir(relPath        , existingDirs                     )         {
  const ancestors = ancestorDirs(relPath);
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const dir = ancestors[i] ?? "";
    if (existingDirs.has(dir)) return dir;
  }
  return "";
}

/** 将目标行（1-based）滚到视口居中偏上（约 35% 处）。 */
export function computeLineScrollTop(line        , totalLines        , rowHeight        , viewportHeight        )         {
  if (totalLines <= 0 || rowHeight <= 0) return 0;
  const clamped = Math.max(1, Math.min(totalLines, Math.floor(line)));
  return Math.max(0, (clamped - 1) * rowHeight - Math.floor(Math.max(rowHeight, viewportHeight) * 0.35));
}

/** 计算当前视口可见的 1-based 行区间。 */
export function computeVisibleLines(scrollTop        , viewportHeight        , rowHeight        , totalLines        )                               {
  if (totalLines <= 0 || rowHeight <= 0) return undefined;
  const top = Math.max(0, scrollTop);
  const first = Math.max(1, Math.min(totalLines, Math.floor(top / rowHeight) + 1));
  const last = Math.max(first, Math.min(totalLines, Math.ceil((top + Math.max(rowHeight, viewportHeight)) / rowHeight)));
  return [first, last];
}

/** gitDiff 目标按未暂存优先（冲突 / 未暂存 / 未跟踪），没有再取暂存区。 */
export function pickGitDiffForPath(classified                     , rawPath        )                            {
  const clean = normalizeRelPath(rawPath);
  if (!clean) return null;
  const buckets                          = [classified.unmerged, classified.unstaged, classified.untracked, classified.staged];
  for (const list of buckets) {
    const hit = list.find((item) => normalizeRelPath(item.path) === clean);
    if (hit) return { path: hit.path, section: hit.section, ...(hit.origPath ? { origPath: hit.origPath } : {}) };
  }
  return null;
}

/** 按提交哈希前缀匹配（大小写不敏感）。 */
export function findCommitByOid(commits                            , oid        )                              {
  const needle = oid.trim().toLowerCase();
  return needle ? commits.find((c) => c.oid.toLowerCase().startsWith(needle)) : undefined;
}
