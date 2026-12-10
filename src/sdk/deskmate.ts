/**
 * Deskmate 插件接口 1.10.0 类型定义与连接桥（向后兼容 1.9 宿主）。
 * 形状严格对齐 Deskmate 仓库 server/src/plugins/sdk-types.ts。
 */

export type Values = Record<string, boolean | number | string>;

export interface Theme {
  scheme: "light" | "dark";
  locale: string;
  vars: Record<string, string>;
}

export interface Frame {
  width: number;
  height: number;
  cells?: { w: number; h: number };
  mode?: "card" | "expanded";
}

export interface WorkspaceEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size?: number;
  mtimeMs?: number;
}

export interface WorkspaceListing {
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export type WorkspaceStat = { path: string } & (
  | { missing: true }
  | { kind: WorkspaceEntry["kind"]; size: number; mtimeMs: number }
);

export type WorkspaceText =
  | { binary: true; size: number }
  | { binary: false; size: number; text: string; truncated: boolean };

export interface WorkspaceInvalidation {
  project: string;
  epoch: number;
  seq: number;
  invalidatedDirs: string[];
  invalidatedFiles: string[];
  dirsOnly: boolean;
  git: { worktree: boolean; shared: boolean };
  resyncRequired: boolean;
}

export interface WorkspaceRepo {
  subdir: boolean;
  linked: boolean;
}

export interface WorkspaceStatusFile {
  path: string;
  origPath?: string;
  x: string;
  y: string;
  kind: "changed" | "renamed" | "unmerged" | "untracked" | "ignored";
}

export interface WorkspaceStatus {
  branch: {
    oid?: string;
    head?: string;
    upstream?: string;
    ahead?: number;
    behind?: number;
  };
  files: WorkspaceStatusFile[];
}

export interface WorkspaceCommit {
  oid: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  subject: string;
}

/** 一次提交的完整详情（插件接口 1.10）：含正文全文与所属分支列表。 */
export interface WorkspaceCommitDetail extends WorkspaceCommit {
  body: string;
  truncated: boolean;
  branches: string[];
  branchesTotal: number;
}

export interface WorkspaceRef {
  name: string;
  remote: boolean;
  oid: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  gone?: boolean;
  current: boolean;
}

export interface WorkspaceWorktree {
  /** 工作树目录的名字，不是完整路径 */
  name: string;
  /** 是不是项目所在的这一个 */
  current: boolean;
  head?: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

export interface WorkspaceStash {
  ref: string;
  oid: string;
  time: number;
  subject: string;
}

export interface WorkspaceNumstat {
  path: string;
  origPath?: string;
  added: number | null;
  deleted: number | null;
}

export interface WorkspaceProject {
  id: string;
  name: string;
}

export interface WorkspaceApi {
  projects(): Promise<WorkspaceProject[]>;
  request(project: string): Promise<boolean>;
  list(project: string, dir: string, opts?: { limit?: number }): Promise<WorkspaceListing>;
  stat(project: string, paths: string[]): Promise<WorkspaceStat[]>;
  read(project: string, path: string, opts?: { maxBytes?: number }): Promise<WorkspaceText>;
  contentUrl(project: string, path: string): string;
  watch(project: string, fn: (n: WorkspaceInvalidation) => void): () => void;
}

export type GitUpdateResult =
  | { status: "updated"; from: string; to: string }
  | { status: "upToDate" | "diverged" | "noUpstream" | "checkedOutElsewhere" };

export type GitPushResult =
  | { status: "pushed" | "forced" | "cancelled" | "stale" | "upToDate" }
  | { status: "rejected"; detail: string };

export interface WorkspaceGitApi {
  repo(project: string): Promise<WorkspaceRepo>;
  status(project: string): Promise<WorkspaceStatus>;
  /** 分页读取提交历史；ref 给分支名或提交号就看它的（插件接口 1.10），不给是当前分支。 */
  log(project: string, opts?: { limit?: number; skip?: number; ref?: string }): Promise<WorkspaceCommit[]>;
  /** 一次提交的详情（插件接口 1.10）：说明正文全文（超 64 KiB 截断）与包含它的分支列表（最多 50 个）。 */
  commit?(project: string, opts: { commit: string }): Promise<WorkspaceCommitDetail>;
  /** 某次提交改了哪些文件、各增删多少行（插件接口 1.10）；commit 是 7 到 40 位小写十六进制。 */
  commitFiles?(project: string, opts: { commit: string }): Promise<WorkspaceNumstat[]>;
  refs(project: string): Promise<WorkspaceRef[]>;
  worktrees(project: string): Promise<WorkspaceWorktree[]>;
  stashes(project: string): Promise<WorkspaceStash[]>;
  numstat(project: string, opts?: { staged?: boolean }): Promise<WorkspaceNumstat[]>;
  /** 更新一个本地分支（插件接口 1.10，需 gitWrite 权限）：仅快进。 */
  update?(project: string, opts: { branch: string }): Promise<GitUpdateResult>;
  /** 请宿主打开推送确认框（插件接口 1.10，需 gitWrite 权限）；强制推送由主人在宿主框内选择。 */
  push?(project: string, opts: { branch: string }): Promise<GitPushResult>;
  /** 读取一个项目相对路径的补丁；给了 commit 就是那次提交里这个文件的改动（插件接口 1.10）。 */
  diff(
    project: string,
    path: string,
    opts?: { staged?: boolean; commit?: string },
  ): Promise<{ patch: string; truncated: boolean }>;
}

/** 「打开」的目标（插件接口 1.8 / 1.10）：路径是项目内相对路径 */
export type OpenTarget =
  | { kind: "file"; project: string; path: string; line?: number }
  | { kind: "gitDiff"; project: string; path: string; commit?: string }
  | { kind: "commit"; project: string; oid: string }
  | { kind: "branch"; project: string; name: string };

/** 宿主交给页面的一次「打开」。follow 是 agent 干活时顺带碰到的：跟不跟由页面定 */
export interface OpenEvent {
  target: OpenTarget;
  source: "user" | "agent" | "follow";
}

export interface ToolCallInfo {
  origin?: { session: string; project: string };
}

/** 对话工作台里的视图页面：自己是哪个视图、属于哪个对话和项目（插件接口 1.9） */
export interface ViewContext {
  id: string;
  session: string;
  project: string;
}

export interface PluginToolSpec {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  effect?: "read" | "local" | "outward";
  run(args: Record<string, unknown>, call: ToolCallInfo): unknown;
}

export interface PluginContext {
  /** 只有会话插件的视图页面有；后台、设置页里是 undefined */
  view?: ViewContext | undefined;
  /** 请宿主把目标开到对应对话的工作台视图里；file、gitDiff 的 path 可给项目根里的绝对路径，回来的是转好的目标 */
  open(target: OpenTarget, opts?: { session?: string; source?: "agent" | "follow" }): Promise<OpenTarget>;
  /** 只在页面里有：宿主交来要打开的目标 */
  onOpen(fn: (event: OpenEvent) => void): () => void;
  tools: { register(tools: PluginToolSpec[]): Promise<void> };
  broadcast(topic: string, data: unknown): Promise<void>;
  onMessage(topic: string, fn: (data: unknown) => void): () => void;
  id: string;
  apiVersion: string;
  api?: {
    version: string;
    granted: {
      hosts: string[];
      media: boolean;
      pet: boolean;
      systemMonitor: boolean;
      tools: boolean;
      workspace: { files: boolean; git: boolean; gitWrite?: boolean };
    };
  };
  workspace: WorkspaceApi;
  git: WorkspaceGitApi;
  ui: {
    visible(): boolean;
    frame(): Frame | undefined;
    onVisibility(fn: (visible: boolean) => void): () => void;
    onFrame(fn: (frame: Frame) => void): () => void;
  };
  settings: {
    get(): Values;
    set?(key: string, value: boolean | number | string): Promise<Values>;
    onChange(fn: (values: Values) => void): () => void;
  };
  data: {
    onChange?(fn: (key: string | null) => void): () => void;
    get(): Promise<Record<string, unknown>>;
    save(value: Record<string, unknown>): Promise<void>;
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
  };
  cache?: {
    onCleared(fn: () => void): () => void;
  };
  onDispose?(fn: () => void | Promise<void>): () => void;
  theme(): Theme | undefined;
  onTheme(fn: (theme: Theme) => void): () => void;
}

export interface ApiLikeError {
  code?: number;
  message?: string;
  params?: Record<string, unknown>;
}

/** 宿主返回「项目未授权」（40303 / err.workspace.notGranted）。 */
export function isNotGrantedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as ApiLikeError;
  return e.code === 40303 || e.message === "err.workspace.notGranted";
}

/** 宿主返回「不是 Git 仓库或位于子目录」（42205 / err.git.notRepo）。 */
export function isNotGitRepoError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as ApiLikeError;
  return e.code === 42205 || e.message === "err.git.notRepo";
}

/** 宿主返回「超出体积上限」（41300 / err.request.tooLarge）。 */
export function isTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as ApiLikeError;
  return e.code === 41300 || e.message === "err.request.tooLarge";
}

/** 宿主返回「路径不存在」（40408 / err.workspace.notFound）。 */
export function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as ApiLikeError;
  return e.code === 40408 || e.message === "err.workspace.notFound";
}

type DevBridge = {
  __DESKMATE_DEV_CONNECT__?: () => Promise<PluginContext>;
};

/**
 * 连接宿主 SDK。
 * 在真实 Deskmate 中加载 /__deskmate/sdk.js；
 * 在本地 dev/preview.html 中只读取本窗口 globalThis 注入的 __DESKMATE_DEV_CONNECT__（绝不跨源读 parent）。
 */
export async function connect(): Promise<PluginContext> {
  const g = globalThis as unknown as DevBridge;
  if (typeof g.__DESKMATE_DEV_CONNECT__ === "function") {
    return g.__DESKMATE_DEV_CONNECT__();
  }
  const url = "/__deskmate/sdk.js";
  const sdk = (await import(url)) as { connect(): Promise<PluginContext> };
  return sdk.connect();
}
