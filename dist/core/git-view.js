/**
 * Git 页面纯逻辑视图状态与失效规划（无 DOM 依赖，可独立单测）。
 */
             
                        
               
                    
                            
import { normalizeRelPath, shortOid } from "./format.js";
                                                                                      

                                     
               
                         
                    
 

                                      
                     
                              
 

                                  
                        
                         
 

                                  
                
                  
 

/**
 * 收到宿主失效通知时，决定 Git 页面是否要整片重取 Git 数据或仅刷新当前打开的 Diff。
 * 严格按宿主 1.7.0 契约只认 resyncRequired 与 git.worktree / git.shared。
 */
export function planGitInvalidation(
  notice                       ,
  selectedDiffPath               ,
)                      {
  const reloadGit = Boolean(
    notice.resyncRequired || notice.git?.worktree || notice.git?.shared,
  );
  if (reloadGit) {
    return { reloadGit: true, reloadSelectedDiff: false };
  }
  const cleanSelected = selectedDiffPath ? normalizeRelPath(selectedDiffPath) : null;
  const touched = Boolean(
    cleanSelected &&
      (notice.dirsOnly ||
        notice.invalidatedFiles.some((f) => normalizeRelPath(f) === cleanSelected)),
  );
  return { reloadGit: false, reloadSelectedDiff: touched };
}

/**
 * 刷新改动列表后决定右侧应选中的 Diff 目标：
 * 若原选中项（同路径同分组）仍在列表中则保留，否则回退到第一项改动，无改动返回 null。
 */
export function resolveSelectedDiffTarget(
  classified                     ,
  current                           ,
)                            {
  const allItems               = [
    ...classified.unmerged,
    ...classified.staged,
    ...classified.unstaged,
    ...classified.untracked,
  ];
  const kept = current
    ? allItems.find((i) => i.path === current.path && i.section === current.section)
    : undefined;
  const pick = kept ?? allItems[0];
  if (!pick) return null;
  return {
    path: pick.path,
    section: pick.section,
    ...(pick.origPath ? { origPath: pick.origPath } : {}),
  };
}

/** 改动分组到中文短标签的映射。 */
export function sectionLabel(sec               )         {
  switch (sec) {
    case "staged":
      return "暂存区";
    case "unstaged":
      return "工作区";
    case "untracked":
      return "未跟踪";
    case "unmerged":
      return "冲突";
  }
}

/** 把引用列表拆分为本地分支与远程分支。 */
export function partitionRefs(refs                         )                  {
  const local                 = [];
  const remote                 = [];
  for (const r of refs) {
    if (r.remote) remote.push(r);
    else local.push(r);
  }
  return { local, remote };
}

/** 提取工作树展示标题与状态标签列表。 */
export function formatWorktreeSummary(wt                   )                  {
  const title = wt.branch ?? (wt.detached ? `游离 ${shortOid(wt.head)}` : "bare");
  const flags           = [];
  if (wt.bare) flags.push("bare");
  if (wt.locked) flags.push("锁定");
  if (wt.prunable) flags.push("可清理");
  return { title, flags };
}

/** 判断提交历史是否还有下一页可加载。 */
export function hasMoreCommitPages(
  isSubdir         ,
  fetchedCount        ,
  pageSize        ,
)          {
  return !isSubdir && pageSize > 0 && fetchedCount >= pageSize;
}

/**
 * 判断是否需要建立新的工作区监听：
 * 页面不可见时不监听；已在监听同一个项目时不重复退订再订阅，
 * 避免宿主 watch 成功后下发初始 resyncRequired 触发「重拉 → 重订 → 再 resync」死循环。
 */
export function shouldStartWatch(
  activeWatchedProject               ,
  nextProject        ,
  visible         ,
)          {
  return visible && activeWatchedProject !== nextProject;
}
