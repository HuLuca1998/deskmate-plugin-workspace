/** Deskmate 插件接口 3.0 的页面 / 命令上下文与工作区插件的数据类型。 */

export type Values = Record<string, boolean | number | string>;

export interface Theme {
  scheme: "light" | "dark";
  locale: string;
  vars: Record<string, string>;
  /** 开在 macOS 客户端里（宿主插件接口 2.2.0 起；旧宿主没有） */
  client?: boolean;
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
  /** encoding 只在文件不是 UTF-8 时有：gb18030 是按它解出来的，unknown 是认不出、硬按 UTF-8 解的（可能是乱码） */
  | { binary: false; size: number; text: string; truncated: boolean; encoding?: "gb18030" | "unknown" };

export interface WorkspaceFindResult {
  paths: string[];
  total: number;
  partial: boolean;
}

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

/** 一次提交的完整详情：含正文全文与所属分支列表。 */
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
  list(project: string, dir: string, opts?: { limit?: number }): Promise<WorkspaceListing>;
  stat(project: string, paths: string[]): Promise<WorkspaceStat[]>;
  read(project: string, path: string, opts?: { maxBytes?: number }): Promise<WorkspaceText>;
  contentUrl(project: string, path: string): Promise<string>;
  /**
   * 按名字在整个项目里找文件：paths 是排好先后的前若干个（最多 200），total 是一共匹配多少，
   * partial 是文件清单没列全（没找到不等于没有）。
   */
  find(project: string, query: string, opts?: { includeIgnored?: boolean; includeHidden?: boolean; limit?: number }): Promise<WorkspaceFindResult>;
  /** revealed：这个文件「打开」就是运行它（终端脚本、应用包……），后台没有打开，改成在访达里选中 */
  openDefault(project: string, path: string): Promise<{ path: string; revealed?: boolean }>;
  reveal(project: string, path: string): Promise<{ path: string }>;
  /**
   * 看着项目的变化：页面看得见时每隔 intervalMs（默认 1.5 秒）调一次便宜的 workspace.changes，变了才回调；
   * 第一次查完先来一个 resyncRequired（补上没在看的这段时间）。interest 每次查之前取：要盯的目录、文件
   */
  watch(
    project: string,
    fn: (n: WorkspaceInvalidation) => void,
    opts?: { interest?: () => WatchInterest; intervalMs?: number },
  ): () => void;
}

/** 页面要盯的东西：目录（项目相对路径，"" 是根）看里面有没有增删改名，文件看内容改没改 */
export interface WatchInterest {
  dirs?: string[];
  files?: string[];
}

/** workspace.changes 的回答：token 下次原样带回（页面不用懂它），changed 是比上次变了的；第一次查只给 token */
export interface WorkspaceChangeResult {
  token: unknown;
  changed: null | {
    invalidatedDirs: string[];
    invalidatedFiles: string[];
    git: { worktree: boolean; shared: boolean };
  };
}

export type GitUpdateResult =
  | { status: "updated"; from: string; to: string }
  | { status: "upToDate" | "diverged" | "noUpstream" | "checkedOutElsewhere" };

export const PUSH_TIMEOUT_MS = 10 * 60_000;

export type GitPushResult =
  | { status: "pushed" | "forced" | "cancelled" | "stale" | "upToDate" }
  | { status: "rejected"; detail: string };

export interface GitPushPreview {
  requestId: string;
  project: WorkspaceProject;
  branch: string;
  remote: string;
  remoteBranch: string;
  remoteOid: string | null;
  ahead: Pick<WorkspaceCommit, "oid" | "author" | "time" | "subject">[];
  aheadTotal: number;
  behind: number;
  files: WorkspaceNumstat[];
  filesTotal: number;
}

export type GitPushPreviewResult =
  | { status: "preview"; preview: GitPushPreview }
  | { status: "upToDate" | "cancelled" };

export interface WorkspaceGitApi {
  repo(project: string): Promise<WorkspaceRepo>;
  status(project: string): Promise<WorkspaceStatus>;
  /** 分页读取提交历史；ref 给分支名或提交号就看它的，不给是当前分支。 */
  log(project: string, opts?: { limit?: number; skip?: number; ref?: string }): Promise<WorkspaceCommit[]>;
  /** 一次提交的详情：说明正文全文（超 64 KiB 截断）与包含它的分支列表（最多 50 个；branchesTotal 为 -1 是没查出来）。 */
  commit(project: string, opts: { commit: string }): Promise<WorkspaceCommitDetail>;
  /** 某次提交改了哪些文件、各增删多少行；commit 是 7 到 64 位小写十六进制。 */
  commitFiles(project: string, opts: { commit: string }): Promise<WorkspaceNumstat[]>;
  refs(project: string): Promise<WorkspaceRef[]>;
  worktrees(project: string): Promise<WorkspaceWorktree[]>;
  stashes(project: string): Promise<WorkspaceStash[]>;
  numstat(project: string, opts?: { staged?: boolean }): Promise<WorkspaceNumstat[]>;
  /** 更新一个本地分支：仅快进。 */
  update(project: string, opts: { branch: string }): Promise<GitUpdateResult>;
  pushPreview(project: string, branch: string): Promise<GitPushPreviewResult>;
  pushCancel(requestId: string): Promise<void>;
  push(project: string, opts: { branch: string; force: boolean; requestId: string }): Promise<GitPushResult>;
  /**
   * 读取一个项目相对路径的补丁；给了 commit 就是那次提交里这个文件的改动。
   * 改名的文件带上改名前的路径（origPath），否则整个文件显示成新增。
   */
  diff(
    project: string,
    path: string,
    opts?: { staged?: boolean; commit?: string; origPath?: string },
  ): Promise<{ patch: string; truncated: boolean }>;
}

/** 「打开」的目标：路径是项目内相对路径 */
export type OpenTarget =
  | { kind: "file"; project: string; path: string; line?: number }
  /** 一个文件夹：在文件树里展开并选中（插件接口 2.1） */
  | { kind: "folder"; project: string; path: string }
  | { kind: "gitDiff"; project: string; path: string; commit?: string }
  | { kind: "commit"; project: string; oid: string }
  | { kind: "branch"; project: string; name: string };

/** 宿主交给页面的一次「打开」。follow 是 agent 干活时顺带碰到的：跟不跟由页面定 */
export interface OpenEvent {
  target: OpenTarget;
  source: "user" | "agent" | "follow";
}

/** 工具调用的来处：从哪个对话、哪个项目调的（宿主的 ctx.origin 里挑出这两样） */
export interface ToolCallInfo {
  origin?: { session: string; project: string };
}

/** 对话工作台里的视图页面：自己是哪个视图、属于哪个对话和项目 */
export interface ViewContext {
  id: string;
  session: string;
  project: string;
}

/** 给 agent 的工具：除了 run，其余原样写进清单的 tools（构建时生成） */
export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  effect?: "read" | "local" | "outward";
}

export interface PluginToolSpec extends ToolSpec {
  run(args: Record<string, unknown>, call: ToolCallInfo): unknown;
}

type Unsubscribe = () => void;

interface Store {
  onChange(fn: (key: string | null) => void): Unsubscribe;
  get(): Promise<Record<string, unknown>>;
  save(value: Record<string, unknown>): Promise<void>;
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
}

interface SharedContext {
  id: string;
  apiVersion: string;
  broadcast(topic: string, data: unknown): Promise<void>;
  onMessage(topic: string, fn: (data: unknown) => void): Unsubscribe;
  settings: {
    get(): Values;
    set(key: string, value: boolean | number | string): Promise<Values>;
    onChange(fn: (values: Values) => void): Unsubscribe;
  };
  data: Store;
  cache: Store & { clear(): Promise<void>; onCleared(fn: () => void): Unsubscribe };
  desktop: { open(card: string): Promise<void>; close(card: string): Promise<void> };
  media: {
    now(): Promise<unknown>;
    control(action: "play" | "pause" | "toggle" | "next" | "previous"): Promise<void>;
    seek(positionMs: number): Promise<void>;
    positionAt(np: { positionMs: number; atMs: number; rate: number; durationMs?: number }, at?: number): number;
    onChange(fn: (np: unknown, available: boolean) => void): Unsubscribe;
  };
}

export interface PluginContext extends SharedContext {
  view?: ViewContext | undefined;
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  open(target: OpenTarget, opts?: { session?: string }): Promise<OpenTarget>;
  onOpen(fn: (event: OpenEvent) => void): Unsubscribe;
  ui: {
    visible(): boolean;
    frame(): Frame | undefined;
    onVisibility(fn: (visible: boolean) => void): Unsubscribe;
    onFrame(fn: (frame: Frame) => void): Unsubscribe;
  };
  theme(): Theme | undefined;
  onTheme(fn: (theme: Theme) => void): Unsubscribe;
  /** 开在 macOS 客户端里（宿主插件接口 2.2.0 起）；旧宿主没有这个方法，调用方按 false 处理 */
  inClient?(): boolean;
  /**
   * 对话（宿主插件接口 2.4.0 起；旧宿主没有）：addRef 在主人点的这个窗口里，把 `@路径` 插进对话的输入框。
   * session 不写用视图所在的对话；路径相对项目、或项目里的绝对路径。认不得、对话没开着时抛错
   */
  chat?: {
    addRef(path: string, opts?: { session?: string }): Promise<{ session: string; path: string; dir?: true }>;
  };
  /**
   * 按对话报「我现在看着什么」（插件接口 3.0）：宿主按对话存着，agent 调工具时命令按调用方的对话读。
   * session 不写用视图所在的对话；值 null 是删。只在宿主内存里，app 重启要页面再报
   */
  session: {
    set(key: string, value: unknown, opts?: { session?: string }): Promise<void>;
    get<T = unknown>(key: string, opts?: { session?: string }): Promise<T>;
  };
}

interface CommandStore {
  get(): Promise<Record<string, unknown>>;
  save(value: Record<string, unknown>): Promise<void>;
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
}

/**
 * 一条命令拿到的 ctx（插件接口 3.0，宿主 server/src/plugins/runner.ts 的 buildContext）。
 * 宿主有调用时才起插件进程，跑完留 30 秒就退：这里的东西每次调用现给，内存里的只能当缓存。
 */
export interface CommandContext {
  id: string;
  dir: string;
  dataDir: string;
  cacheDir: string;
  mode: string;
  apiVersion: string;
  /** tool：agent 调工具；call：页面调；其余是开场带入、回执、触发器 */
  kind: "call" | "tool" | "context" | "receipt" | "trigger";
  /** 工具调用的来处：对话、项目、哪家 agent、勾了的资源；页面调的是 null */
  origin: { session?: string; project?: string; agent?: string; resources?: string[] } | null;
  /** 超时、宿主不等了：长命令看它停 */
  signal: AbortSignal;
  log(...args: unknown[]): void;
  settings: { get(): Values; set(key: string, value: boolean | number | string): Promise<Values> };
  data: CommandStore;
  cache: CommandStore & { clear(): Promise<void> };
  /** 推给这个插件开着的页面（页面 ctx.onMessage 收） */
  emit(topic: string, data?: unknown): Promise<void>;
  projects: { list(): Promise<(WorkspaceProject & { path: string })[]> };
  /** 页面按对话报的状态；session 不写就是调用方（origin）的对话，没有对话回 null */
  session: { get(key: string, session?: string): Promise<unknown> };
  open(target: OpenTarget, opts?: { session?: string; source?: string }): Promise<OpenTarget>;
}

/** main 导出的一条命令 */
export type Command = (params: unknown, ctx: CommandContext) => unknown;

export interface ApiLikeError {
  code?: number;
  message?: string;
  params?: Record<string, unknown>;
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

/** 后台返回「不是普通文件」（42204 / err.workspace.notFile）：文件夹、管道之类。 */
export function isNotFileError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as ApiLikeError;
  return e.code === 42204 || e.message === "err.workspace.notFile";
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
