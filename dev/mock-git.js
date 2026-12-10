/**
 * 本地仿真宿主（dev/preview.html）的 Git 1.10 仿真数据与接口实现：
 * - 为多条本地/远程分支与工作树生成各自独立且与当前分支有共同祖先的提交历史；
 * - 提供 commitFiles（含少量改动、改名、二进制、空提交、初始提交、合并提交与 200 文件大提交）及带 commit 的 diff；
 * - 严格按宿主 1.10 规则校验 commit（7~40 位小写十六进制），1.9 模式下主动屏蔽 1.10 能力以验证降级。
 */

const COMMIT_RE = /^[0-9a-f]{7,40}$/;

function makeOid(seed, idx) {
  let h = 2166136261;
  const s = `${seed}#${idx}`;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  const a = (h >>> 0).toString(16).padStart(8, "0");
  const b = (Math.imul(h ^ 0x9e3779b9, 2246822519) >>> 0).toString(16).padStart(8, "0");
  const c = (Math.imul(h ^ 0x85ebca6b, 3266489917) >>> 0).toString(16).padStart(8, "0");
  const d = (Math.imul(h ^ 0xc2b2ae35, 668265263) >>> 0).toString(16).padStart(8, "0");
  const e = ((idx + 0x10000000) >>> 0).toString(16).padStart(8, "0");
  return `${a}${b}${c}${d}${e}`;
}

function make200Files(prefix) {
  const out = [
    { path: `${prefix}/src/core/branch-history.ts`, origPath: `${prefix}/src/core/history-old.ts`, added: 184, deleted: 42 },
    { path: `${prefix}/assets/preview-banner.png`, added: null, deleted: null },
  ];
  for (let i = 3; i <= 200; i++) {
    const num = String(i).padStart(3, "0");
    if (i % 37 === 0) {
      out.push({ path: `${prefix}/assets/icons/glyph-${num}.png`, added: null, deleted: null });
    } else if (i % 29 === 0) {
      out.push({
        path: `${prefix}/modules/group-${i % 8}/service-${num}.ts`,
        origPath: `${prefix}/modules/group-${i % 8}/legacy-${num}.ts`,
        added: 12 + (i % 40),
        deleted: 5 + (i % 19),
      });
    } else {
      out.push({
        path: `${prefix}/packages/workspace-core/sub-${i % 10}/module-${num}.ts`,
        added: 4 + ((i * 7) % 68),
        deleted: (i * 3) % 24,
      });
    }
  }
  return out;
}

const SAMPLE_SMALL_FILES = [
  { path: "server/src/plugins/sdk-types.ts", added: 28, deleted: 6 },
  { path: "server/src/workspace/git-commit-files.ts", origPath: "server/src/workspace/git-show.ts", added: 94, deleted: 18 },
  { path: "client/src/views/git/branch-history-panel.ts", added: 142, deleted: 31 },
  { path: "client/src/assets/branch-preview-dark.png", added: null, deleted: null },
  { path: "docs/adr-024-分支历史与提交文件.md", added: 56, deleted: 4 },
  { path: "scripts/verify-plugin-sdk.ts", added: 19, deleted: 0 },
];

export function createMockGit110(fixture, syntheticRefs, apiErr) {
  const baseLog = fixture.git.log || [];
  const baseRefs = syntheticRefs ?? fixture.git.refs ?? [];
  const currentHeadName = fixture.git.status?.branch?.head || "main";

  // 规范化工作树形状，保证每项都有 name / current
  const worktrees = (fixture.git.worktrees || []).map((w) => {
    const name = w.name || (w.path ? String(w.path).split("/").filter(Boolean).pop() : "worktree");
    const current = typeof w.current === "boolean" ? w.current : Boolean(w.branch && w.branch === currentHeadName);
    return {
      name,
      current,
      ...(w.head ? { head: w.head } : {}),
      ...(w.branch ? { branch: w.branch } : {}),
      detached: Boolean(w.detached),
      bare: Boolean(w.bare),
      locked: Boolean(w.locked),
      prunable: Boolean(w.prunable),
    };
  });

  // 如夹具没有 stash，则补两条仿真 stash 供点击检查
  const nowSec = baseLog[0]?.time ? baseLog[0].time + 180 : Math.floor(Date.now() / 1000) - 600;
  const stashes = (fixture.git.stashes && fixture.git.stashes.length > 0)
    ? fixture.git.stashes
    : [
        { ref: "stash@{0}", oid: makeOid("stash-0", 0), time: nowSec, subject: `On ${currentHeadName}: WIP 分支历史过滤与提交详情布局` },
        { ref: "stash@{1}", oid: makeOid("stash-1", 1), time: nowSec - 7200, subject: "On main: 临时保存图标与配色微调" },
      ];

  // 为特殊分支构造各自独立历史（挂在 baseLog 的公共祖先上，方便展示领先/落后与独有提交圆点）
  const branchLogs = new Map();
  const commitFilesMap = new Map();
  const commitDiffsMap = new Map();

  if (baseLog[0]) commitFilesMap.set(baseLog[0].oid, SAMPLE_SMALL_FILES);
  if (baseLog[1]) commitFilesMap.set(baseLog[1].oid, make200Files("deskmate"));
  if (baseLog[2]) commitFilesMap.set(baseLog[2].oid, SAMPLE_SMALL_FILES.slice(0, 4));
  if (baseLog[3]) commitFilesMap.set(baseLog[3].oid, []); // 空提交示例

  for (const st of stashes) {
    commitFilesMap.set(st.oid, [
      { path: "src/ui/git-page.ts", added: 48, deleted: 12 },
      { path: "ui/git.css", added: 35, deleted: 9 },
      { path: "assets/stash-sketch.png", added: null, deleted: null },
    ]);
  }

  function buildBranchHistory(refName) {
    if (branchLogs.has(refName)) return branchLogs.get(refName);
    if (refName === currentHeadName) return baseLog;

    // main / origin/main：落后当前分支 4 条，便于测试「纯落后」
    if (refName === "main" || refName === "origin/main") {
      const sliced = baseLog.slice(Math.min(4, Math.max(0, baseLog.length - 1)));
      branchLogs.set(refName, sliced);
      return sliced;
    }

    const baseIdx = Math.min(3, Math.max(0, baseLog.length - 1));
    const anchor = baseLog[baseIdx];
    const anchorTime = (anchor?.time ?? nowSec) + 900;
    const isDesign = refName.includes("design") || refName.includes("assets");
    const uniqueSpecs = isDesign
      ? [
          { subject: "feat(design): 补齐分支树「当前检出」与「正在看」双状态色阶", author: "mia", email: "mia@deskmate.dev", files: SAMPLE_SMALL_FILES },
          { subject: "chore(design): 批量同步 200 个多尺寸矢量与主题映射表", author: "mia", email: "mia@deskmate.dev", files: make200Files("design-tokens") },
          { subject: "chore(design): 记录空里程碑标记（--allow-empty）", author: "mia", email: "mia@deskmate.dev", files: [] },
        ]
      : [
          { subject: `feat(${refName}): 接入 1.10 只读分支提交历史与虚拟文件列表`, author: "luca", email: "luca@deskmate.dev", files: SAMPLE_SMALL_FILES },
          { subject: `fix(${refName}): 切换分支时保持列表不闪白并回到顶部`, author: "luca", email: "luca@deskmate.dev", files: SAMPLE_SMALL_FILES.slice(0, 3) },
          { subject: `test(${refName}): 补齐分支对比与 1.9 宿主降级单测`, author: "alex", email: "alex@deskmate.dev", files: SAMPLE_SMALL_FILES.slice(2, 5) },
        ];

    const built = [];
    for (let i = uniqueSpecs.length - 1; i >= 0; i--) {
      const oid = makeOid(refName, i);
      const prevParent = built.length > 0 ? built[0].oid : anchor?.oid;
      const spec = uniqueSpecs[i];
      const commit = {
        oid,
        parents: prevParent ? [prevParent] : [],
        author: spec.author,
        email: spec.email,
        time: anchorTime + (uniqueSpecs.length - i) * 1400,
        subject: spec.subject,
      };
      built.unshift(commit);
      commitFilesMap.set(oid, spec.files);
    }

    // 末尾补一条初始提交（parents: []）供演示首个提交
    const tail = baseLog.slice(baseIdx);
    const full = [...built, ...tail];
    branchLogs.set(refName, full);
    return full;
  }

  function resolveLog(ref) {
    if (!ref) return baseLog;
    // 支持按提交号直接查单条提交（含任意分支与 baseLog）
    if (COMMIT_RE.test(ref)) {
      const inBase = baseLog.find((c) => c.oid.startsWith(ref));
      if (inBase) return [inBase];
      for (const list of branchLogs.values()) {
        const hit = list.find((c) => c.oid.startsWith(ref));
        if (hit) return [hit];
      }
      // 若工作树游离 HEAD 指向某个未展开分支的 oid，构造一条游离历史
      const wt = worktrees.find((w) => w.head?.toLowerCase().startsWith(ref));
      if (wt) return buildBranchHistory(`detached/${wt.name}`);
      return baseLog.slice(Math.min(2, baseLog.length));
    }
    return buildBranchHistory(ref);
  }

  function resolveCommitFiles(commit) {
    if (!COMMIT_RE.test(commit)) throw apiErr(40001, "err.request.badJson", { field: "commit" });
    if (commitFilesMap.has(commit)) return commitFilesMap.get(commit);
    for (const [k, v] of commitFilesMap.entries()) {
      if (k.startsWith(commit)) return v;
    }
    // 兜底为任意历史提交生成稳定可点的文件列表
    return SAMPLE_SMALL_FILES.slice(0, 4);
  }

  function resolveCommitDiff(path, commit) {
    if (!COMMIT_RE.test(commit)) throw apiErr(40001, "err.request.badJson", { field: "commit" });
    const key = `${commit}:${path}`;
    if (commitDiffsMap.has(key)) return commitDiffsMap.get(key);
    if (/\.(png|jpg|jpeg|webp|ico)$/i.test(path)) {
      return { patch: `diff --git a/${path} b/${path}\nBinary files a/${path} and b/${path} differ\n`, truncated: false };
    }
    const short = commit.slice(0, 7);
    const patch = [
      `diff --git a/${path} b/${path}`,
      `index 4a81c02..${short} 100644`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -14,9 +14,15 @@ export interface WorkspaceGitApi {`,
      `   repo(project: string): Promise<WorkspaceRepo>;`,
      `   status(project: string): Promise<WorkspaceStatus>;`,
      `-  log(project: string, opts?: { limit?: number; skip?: number }): Promise<WorkspaceCommit[]>;`,
      `+  /** 分页读取提交历史；ref 给分支名或提交号就看它的（提交 ${short}）。 */`,
      `+  log(project: string, opts?: { limit?: number; skip?: number; ref?: string }): Promise<WorkspaceCommit[]>;`,
      `+  commitFiles(project: string, opts: { commit: string }): Promise<WorkspaceNumstat[]>;`,
      `   refs(project: string): Promise<WorkspaceRef[]>;`,
      `   worktrees(project: string): Promise<WorkspaceWorktree[]>;`,
      `   stashes(project: string): Promise<WorkspaceStash[]>;`,
      `-  diff(project: string, path: string, opts?: { staged?: boolean }): Promise<{ patch: string; truncated: boolean }>;`,
      `+  diff(`,
      `+    project: string,`,
      `+    path: string,`,
      `+    opts?: { staged?: boolean; commit?: string },`,
      `+  ): Promise<{ patch: string; truncated: boolean }>;`,
      ` }`,
    ].join("\n");
    const res = { patch, truncated: false };
    commitDiffsMap.set(key, res);
    return res;
  }

  return {
    refs: baseRefs,
    worktrees,
    stashes,
    resolveLog,
    resolveCommitFiles,
    resolveCommitDiff,
  };
}
