/**
 * 本地仿真宿主（dev/preview.html）的 Git 1.10 仿真数据与接口实现：
 * - 为多条本地/远程分支与工作树生成各自独立且与当前分支有共同祖先的提交历史；
 * - 支持生成 1000+ 提交用于提交列表虚拟滚动帧率压测；
 * - 提供 commitFiles（少量改动、改名、二进制、空提交、200 文件大提交）及带 commit 的 diff；
 * - 提供 update / push 写操作仿真（支持切换全部返回状态与 42206 错误，push 在页面确认后执行，成功后发失效通知）。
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

const SAMPLE_MULTILINE_BODY = [
  "背景：",
  "- 此前单靠进程启动瞬间的 exec 探针，在机器负载高时容易错过窗口导致偶发失败。",
  "- 改为写入就绪标记并等待显式握手后继续验证，避免时间竞争。",
  "",
  "主要改动：",
  "  1. 把假更新程序改为原子写状态文件 + 超时保护；",
  "  2. 清理冗余轮询等待，单测耗时从 4.2s 降到 0.9s；",
  "  3. 补齐 macOS / Linux 双平台路径校验。",
  "",
  "Verified-by: headless-ci (node --test)",
].join("\n");

const SAMPLE_TRUNCATED_BODY = [
  "按照 adr-025 落地第一批只读外延与写操作服务接口：",
  "- git.update 仅执行快进合并，遇分叉或别的工作树签出原样返回不改动工作区；",
  "- git.push 永远由宿主弹窗确认，强推强制附带远端最新 OID 作 lease 凭据；",
  "- 联网前校验本地仓库危险配置项（42206），避免恶意外链命令执行。",
  "",
  "（以下为较长设计摘录，用于验证正文超过 64 KiB 截断提示与滚动展示…）",
].join("\n");

function build60BranchNames(currentHeadName) {
  const headList = [
    "HEAD",
    currentHeadName,
    "main",
    "design/assets",
    "origin/main",
    "claude/blissful-meninsky-72373b",
    "claude/plugin-system-architecture-653b9a",
    "gemini/chat-open-ui",
    "gemini/client-polish",
    "gemini/env-ui",
  ];
  const seen = new Set(headList);
  const out = [...headList];
  for (let i = 1; out.length < 50; i++) {
    const name = i % 3 === 0 ? `origin/release/2026-q${(i % 4) + 1}/rc-${i}` : `feat/sprint-${String(i).padStart(2, "0")}/item-${i}`;
    if (!seen.has(name)) { seen.add(name); out.push(name); }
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

function makeManyCommits(seedLog, total) {
  if (seedLog.length >= total) return seedLog.slice(0, total);
  const out = seedLog.map((c) => ({ ...c }));
  const authors = [
    ["luca", "luca@deskmate.dev"],
    ["mia", "mia@deskmate.dev"],
    ["alex", "alex@deskmate.dev"],
    ["kai", "kai@deskmate.dev"],
  ];
  const subjects = [
    "feat(git): 对齐 GoLand 五区布局与可拖拽分隔缝",
    "fix(git): 切换分支时保持列表不闪白并回到顶部",
    "refactor(tree): 复用路径前缀树构建提交变更目录树",
    "perf(git): 压缩虚拟行池渲染开销稳定 60fps",
    "test(git): 补齐多选、右键菜单与 1.10 写操作单测",
    "chore(sdk): 同步 1.10 gitWrite 权限与写操作返回类型",
  ];
  const baseTime = (out[out.length - 1]?.time ?? Math.floor(Date.now() / 1000)) - 3600;
  for (let i = out.length; i < total; i++) {
    const oid = makeOid("bench-commit", i);
    const nextOid = i + 1 < total ? makeOid("bench-commit", i + 1) : null;
    const [author, email] = authors[i % authors.length];
    out.push({
      oid,
      parents: nextOid ? [nextOid] : [],
      author,
      email,
      time: baseTime - i * 1800,
      subject: `${subjects[i % subjects.length]} #${i + 1}`,
    });
  }
  return out;
}

export function createMockGit(fixture, syntheticRefs, apiErr, opts = {}) {
  const rawLog = fixture.git.log || [];
  const baseLog = opts.commitCount > 0 ? makeManyCommits(rawLog, opts.commitCount) : rawLog;
  const currentHeadName = fixture.git.status?.branch?.head || "main";
  // 深拷贝 refs 以便仿真 update/push 成功后实时刷新落后/领先数与 OID
  const baseRefs = (syntheticRefs ?? fixture.git.refs ?? []).map((r) => {
    const copy = { ...r };
    if (!syntheticRefs && !copy.remote) {
      if (copy.name === "main" && copy.behind === undefined) { copy.upstream = copy.upstream || "origin/main"; copy.behind = 4; copy.ahead = 0; }
      else if (copy.current && copy.ahead === undefined) { copy.upstream = copy.upstream || `origin/${copy.name}`; copy.ahead = 2; copy.behind = 0; }
      else if (copy.name === "design/assets" && copy.behind === undefined) { copy.upstream = "origin/design/assets"; copy.behind = 3; copy.ahead = 1; }
    }
    return copy;
  });
  const writeConfig = {
    updateResult: opts.updateResult || "updated",
    pushResult: opts.pushResult || "pushed",
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      // 哪儿都没有这个提交：和真 git 一样报错（以前随手回了一段历史，「找不到提交」的说明就永远验不到）
      throw apiErr(50211, "err.git.failed", { exitCode: 128, detail: `fatal: bad object ${ref}` });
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

  async function runUpdate(branch) {
    await sleep(opts.fastWrite ? 20 : 80);
    const mode = writeConfig.updateResult;
    if (mode === "42206") throw apiErr(42206, "err.git.unsafeConfig", { key: "core.sshCommand" });
    if (mode === "upToDate" || mode === "diverged" || mode === "noUpstream" || mode === "checkedOutElsewhere") {
      return { status: mode };
    }
    const target = baseRefs.find((r) => !r.remote && r.name === branch);
    const from = target?.oid || makeOid(`from-${branch}`, 1);
    const to = makeOid(`updated-${branch}`, Date.now() % 100000);
    if (target) { target.oid = to; target.behind = 0; }
    opts.onInvalidate?.({ worktree: false, shared: true });
    return { status: "updated", from, to };
  }

  function previewPush(branch) {
    if (writeConfig.pushResult === "upToDate") return { status: "upToDate" };
    const commits = resolveLog(branch).slice(0, 3);
    const files = commits.length ? resolveCommitFiles(commits[0].oid) : [];
    return { status: "preview", preview: {
      branch, remote: "origin", remoteBranch: branch, remoteOid: commits.at(-1)?.oid ?? null,
      ahead: commits, aheadTotal: commits.length, behind: 0, files, filesTotal: files.length,
    } };
  }

  async function runPush(branch, force) {
    await sleep(opts.fastWrite ? 40 : 180);
    const mode = writeConfig.pushResult;
    if (mode === "42206") throw apiErr(42206, "err.git.unsafeConfig", { key: "credential.helper" });
    if (mode === "cancelled" || mode === "stale" || mode === "upToDate") return { status: mode };
    if (mode === "rejected") return { status: "rejected", detail: "non-fast-forward: 远端分支已有新提交" };
    const target = baseRefs.find((r) => !r.remote && r.name === branch);
    if (target) target.ahead = 0;
    opts.onInvalidate?.({ worktree: false, shared: true });
    return { status: force ? "forced" : "pushed" };
  }

  function resolveCommitDetail(commit) {
    if (!COMMIT_RE.test(commit)) throw apiErr(40001, "err.request.badJson", { field: "commit" });
    let found = baseLog.find((c) => c.oid.startsWith(commit));
    if (!found) {
      for (const list of branchLogs.values()) {
        found = list.find((c) => c.oid.startsWith(commit));
        if (found) break;
      }
    }
    const base = found || {
      oid: commit.padEnd(40, "0"),
      parents: [],
      author: "luca",
      email: "luca@deskmate.dev",
      time: nowSec,
      subject: "提交详情示例",
    };
    if (baseLog[0] && base.oid === baseLog[0].oid) {
      return { ...base, body: SAMPLE_MULTILINE_BODY, truncated: false, branches: build60BranchNames(currentHeadName), branchesTotal: 60 };
    }
    if (baseLog[1] && base.oid === baseLog[1].oid) {
      return { ...base, body: SAMPLE_TRUNCATED_BODY, truncated: true, branches: ["HEAD", currentHeadName, "main"], branchesTotal: 3 };
    }
    return { ...base, body: "", truncated: false, branches: ["HEAD", currentHeadName, "main", "origin/main"], branchesTotal: 4 };
  }

  return {
    refs: baseRefs,
    worktrees,
    stashes,
    resolveLog,
    resolveCommitDetail,
    resolveCommitFiles,
    resolveCommitDiff,
    runUpdate,
    runPush,
    previewPush,
    setWriteConfig(next = {}) {
      if (next.updateResult) writeConfig.updateResult = next.updateResult;
      if (next.pushResult) writeConfig.pushResult = next.pushResult;
    },
  };
}
