import { normalizeRelPath, parentDir } from "./format.js";

/** 语义色档位（映射到主题变量 --ok / --warn / --destructive / --muted-foreground）。 */
                                                           

                                                                             

                             
               
                    
                         
                                          
                
                
                       
                         
 

                                    
                
                
                   
 

                                      
                         
                       
                         
                          
                            
                       
                                                  
                                        
                                                      
                       
 

                                
                
                    
              
                    
                
                 
 

const TONE_PRIORITY                                              = {
  ok: 1,
  warn: 2,
  danger: 3,
};

function toneForCode(code        )                              {
  switch (code) {
    case "A":
    case "?":
      return "ok";
    case "D":
    case "U":
      return "danger";
    default:
      return "warn";
  }
}

function badgeForCode(code        , kind                             )         {
  if (kind === "unmerged") return "U";
  if (kind === "untracked") return "?";
  if (kind === "renamed" && (code === "R" || code === "C")) return code;
  if (code === "A" || code === "M" || code === "D" || code === "R" || code === "C" || code === "T") {
    return code;
  }
  return "M";
}

function markAncestorDirs(
  dirtyDirs                                          ,
  relPath        ,
  tone                             ,
)       {
  let dir = parentDir(relPath);
  while (dir) {
    const prev = dirtyDirs.get(dir);
    if (!prev || TONE_PRIORITY[tone] > TONE_PRIORITY[prev]) {
      dirtyDirs.set(dir, tone);
    }
    dir = parentDir(dir);
  }
}

function numstatLookup(list                                         )                                {
  const map = new Map                          ();
  if (!list) return map;
  for (const item of list) {
    map.set(normalizeRelPath(item.path), item);
  }
  return map;
}

/**
 * 将 porcelain v2 状态归类为 冲突 / 暂存 / 未暂存 / 未跟踪 四组，
 * 同时合并 numstat 并计算文件树逐项装饰与折叠目录脏点。
 */
export function classifyGitStatus(
  status                                    ,
  opts    
                                                
                                                  
   ,
)                      {
  const unmerged               = [];
  const staged               = [];
  const unstaged               = [];
  const untracked               = [];
  const ignoredPaths = new Set        ();
  const fileDecorations = new Map                           ();
  const dirtyDirs = new Map                                     ();

  if (!status) {
    return {
      unmerged,
      staged,
      unstaged,
      untracked,
      ignoredPaths,
      fileDecorations,
      dirtyDirs,
      totalChanges: 0,
    };
  }

  const stagedStats = numstatLookup(opts?.stagedNumstat);
  const unstagedStats = numstatLookup(opts?.unstagedNumstat);

  for (const raw of status.files) {
    const p = normalizeRelPath(raw.path);
    if (!p) continue;
    const orig = raw.origPath ? normalizeRelPath(raw.origPath) : undefined;

    if (raw.kind === "ignored") {
      ignoredPaths.add(p);
      fileDecorations.set(p, { badge: "!", tone: "ignored", ignored: true });
      continue;
    }

    if (raw.kind === "untracked") {
      untracked.push({
        path: p,
        section: "untracked",
        badge: "?",
        tone: "ok",
        added: null,
        deleted: null,
      });
      fileDecorations.set(p, { badge: "U", tone: "ok", ignored: false });
      markAncestorDirs(dirtyDirs, p, "ok");
      continue;
    }

    if (raw.kind === "unmerged") {
      unmerged.push({
        path: p,
        section: "unmerged",
        badge: "U",
        tone: "danger",
        added: null,
        deleted: null,
      });
      fileDecorations.set(p, { badge: "!", tone: "danger", ignored: false });
      markAncestorDirs(dirtyDirs, p, "danger");
      continue;
    }

    // changed 或 renamed：同一文件可能同时在暂存区（x）和工作区（y）都有改动
    const hasStaged = raw.x !== "." && raw.x !== " " && raw.x !== "";
    const hasUnstaged = raw.y !== "." && raw.y !== " " && raw.y !== "";
    let bestTone                                         ;
    let bestBadge = "M";

    if (hasStaged) {
      const badge = badgeForCode(raw.x, raw.kind);
      const tone = toneForCode(badge);
      const st = stagedStats.get(p);
      staged.push({
        path: p,
        ...(orig ? { origPath: orig } : {}),
        section: "staged",
        badge,
        tone,
        added: st ? st.added : null,
        deleted: st ? st.deleted : null,
      });
      bestTone = tone;
      bestBadge = badge;
    }

    if (hasUnstaged) {
      const badge = badgeForCode(raw.y, raw.kind);
      const tone = toneForCode(badge);
      const st = unstagedStats.get(p);
      unstaged.push({
        path: p,
        ...(orig ? { origPath: orig } : {}),
        section: "unstaged",
        badge,
        tone,
        added: st ? st.added : null,
        deleted: st ? st.deleted : null,
      });
      if (!bestTone || TONE_PRIORITY[tone] > TONE_PRIORITY[bestTone]) {
        bestTone = tone;
        bestBadge = badge;
      }
    }

    if (bestTone) {
      fileDecorations.set(p, { badge: bestBadge, tone: bestTone, ignored: false });
      markAncestorDirs(dirtyDirs, p, bestTone);
    }
  }

  const byPath = (a            , b            ) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  unmerged.sort(byPath);
  staged.sort(byPath);
  unstaged.sort(byPath);
  untracked.sort(byPath);

  const uniqueDirtyPaths = new Set        ();
  for (const list of [unmerged, staged, unstaged, untracked]) {
    for (const item of list) uniqueDirtyPaths.add(item.path);
  }

  return {
    unmerged,
    staged,
    unstaged,
    untracked,
    ignoredPaths,
    fileDecorations,
    dirtyDirs,
    totalChanges: uniqueDirtyPaths.size,
  };
}

/** 提炼分支与上游摘要供顶栏展示。 */
export function summarizeBranch(status                                    )                {
  const b = status?.branch;
  const oid = b?.oid ? b.oid.slice(0, 7) : "";
  if (b?.head) {
    return {
      label: b.head,
      detached: false,
      oid,
      ...(b.upstream ? { upstream: b.upstream } : {}),
      ahead: b.ahead ?? 0,
      behind: b.behind ?? 0,
    };
  }
  return {
    label: oid ? `游离 ${oid}` : "未提交",
    detached: Boolean(oid),
    oid,
    ...(b?.upstream ? { upstream: b.upstream } : {}),
    ahead: b?.ahead ?? 0,
    behind: b?.behind ?? 0,
  };
}
