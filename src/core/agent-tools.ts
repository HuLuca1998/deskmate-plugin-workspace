import type { OpenTarget, PluginToolSpec, ToolCallInfo, ToolSpec } from "../sdk/deskmate.ts";
import type { SessionViewId } from "./session-state.ts";

/**
 * 给 agent 的工具（Deskmate adr-022 §4 & adr-023 会话工作台）。插件接口 3.0 起工具静态写在清单里，
 * 清单的 tools 由构建从 TOOL_SPECS 生成；被调时宿主跑同名命令（main.ts）。
 * 各视图页面经 ctx.session.set(viewKey(视图), 状态) 按对话报给宿主，current_view 按调用方的对话读回来。
 */

/** 视图页面报的状态放在宿主按对话分的页面状态里，这是键 */
export const viewKey = (view: SessionViewId) => `view.${view}`;
export const VIEW_IDS: readonly SessionViewId[] = ["preview", "git", "tree"];

/** 某个视图页面经 ctx.session.set 报的当前状态 */
export interface ViewReport {
  session: string;
  view: SessionViewId;
  project: string;
  active: boolean;
  path?: string;
  /** 预览里看得见的行（从 1 数） */
  lines?: [first: number, last: number];
  selection?: string;
  /** Git 视图当前查看的提交短/全哈希 */
  commitOid?: string;
}

/** current_view 返回给 agent 的统一视图快照 */
export interface ViewState {
  session: string;
  view: SessionViewId;
  project: string;
  path?: string;
  lines?: [first: number, last: number];
  selection?: string;
  commitOid?: string;
}

export interface ToolHost {
  open(target: OpenTarget, session: string | undefined): Promise<OpenTarget>;
  /** 项目里有没有这个文件；查询出错时回 undefined */
  exists(project: string, path: string): Promise<boolean | undefined>;
  /** 读取调用方这个对话当前正在看的视图状态 */
  view(session: string): Promise<ViewState | undefined>;
}

/** 一个对话里几个视图报的状态，挑最主要的那个：有选区的预览优先，其次 Git，再其次有文件的预览，最后文件树 */
export function pickView(views: Partial<Record<SessionViewId, ViewState>>): ViewState | undefined {
  const { preview, git, tree } = views;
  if (preview?.selection) return preview;
  if (git?.selection) return git;
  if (preview?.path) return preview;
  if (git?.commitOid || git?.path) return git;
  return preview ?? git ?? tree;
}

/** 宿主存着的视图状态（页面报的，当 unknown）→ 给 agent 看的快照；外形不对、不是这个视图、已经不在看的都不收 */
export function readViewState(raw: unknown, session: string, view: SessionViewId): ViewState | undefined {
  const r = readViewReport(raw);
  if (!r || !r.active || r.view !== view) return undefined;
  const { active: _active, ...state } = r;
  return { ...state, session };
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const NO_PROJECT =
  "Not called from a Deskmate conversation, so there is no project to open this in. Ask the owner to open it from a conversation.";

function failure(err: unknown): string {
  const e = err as { code?: number; message?: string } | null;
  if (e?.code === 40001) return "That target is not valid for this project (a path outside the project root, or a malformed value), so it cannot be shown.";
  return `Could not open it: ${e?.message ?? String(err)}`;
}

async function show(host: ToolHost, call: ToolCallInfo, make: (project: string) => OpenTarget | string): Promise<string> {
  if (!call.origin) return NO_PROJECT;
  const target = make(call.origin.project);
  if (typeof target === "string") return target;
  try {
    const opened = await host.open(target, call.origin.session);
    // 视图开了不等于主人看到了内容：文件不在就照实说，别让模型以为已经给看了
    if (opened.kind === "file" && (await host.exists(opened.project, opened.path)) === false)
      return `There is no file at ${opened.path} in this project. Check the path (list the directory with your own tools) and try again.`;
    const what = "path" in opened ? opened.path : "oid" in opened ? opened.oid : opened.name;
    const line = opened.kind === "file" && opened.line ? ` at line ${opened.line}` : "";
    return `Shown to the owner in this conversation's workbench: ${what}${line}. They can see it now; do not paste its contents.`;
  } catch (err) {
    return failure(err);
  }
}

const PATH = { type: "string", description: "Path inside the conversation's project (relative, or absolute under the project root)." };

/** 给 agent 的工具：清单的 tools 由构建从这里生成（scripts/build.ts），测试核对两边一致 */
export const TOOL_SPECS = [
  {
    name: "open_file",
    title: "在预览视图打开文件",
    description:
      "Show a file to the owner in this conversation's Preview view (rendered preview, optionally scrolled to a line). Call it when the owner asks to see, open, preview or look at a file or document, or right after you create or finish a document they will want to read. Do NOT call it to read a file yourself: use your own file tools for that.",
    effect: "local",
    inputSchema: {
      type: "object",
      properties: { path: PATH, line: { type: "integer", minimum: 1, description: "Line to scroll to (optional)." } },
      required: ["path"],
    },
  },
  {
    name: "show_changes",
    title: "在预览视图看改动",
    description:
      "Show the owner the uncommitted Git changes of one file in this conversation's Preview view: its unstaged changes, or its staged ones when nothing is unstaged (never both at once). Call it when the owner asks what changed in a file, or to review an edit you just made.",
    effect: "local",
    inputSchema: { type: "object", properties: { path: PATH }, required: ["path"] },
  },
  {
    name: "show_commit",
    title: "在 Git 视图看提交",
    description: "Show the owner one Git commit (its message and metadata) in this conversation's Git view.",
    effect: "local",
    inputSchema: {
      type: "object",
      properties: { oid: { type: "string", description: "Commit hash, 7 to 64 hex characters." } },
      required: ["oid"],
    },
  },
  {
    name: "current_view",
    title: "主人正在看什么",
    description:
      "What the owner is looking at in THIS conversation's workbench right now: view, project, file, visible line range and selected text. Call it when the owner says \"this file\", \"this part\", \"what I'm looking at\" or \"the selection\" without naming a path.",
    effect: "read",
    inputSchema: { type: "object" },
  },
] as const satisfies readonly ToolSpec[];

export type ToolName = (typeof TOOL_SPECS)[number]["name"];

type Run = PluginToolSpec["run"];

function runners(host: ToolHost): Record<ToolName, Run> {
  return {
    open_file: (args, call) =>
      show(host, call, (project) => {
        const path = str(args.path);
        if (!path) return "Give the file's path.";
        // 模型常把数字传成字符串："12" 也认
        const n = typeof args.line === "string" && /^\d+$/.test(args.line) ? Number(args.line) : args.line;
        const line = typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : undefined;
        return { kind: "file", project, path, ...(line ? { line } : {}) };
      }),
    show_changes: (args, call) =>
      show(host, call, (project) => {
        const path = str(args.path);
        return path ? { kind: "gitDiff", project, path } : "Give the changed file's path.";
      }),
    show_commit: (args, call) =>
      show(host, call, (project) => {
        const oid = str(args.oid)?.toLowerCase();
        return oid && /^[0-9a-f]{7,64}$/.test(oid) ? { kind: "commit", project, oid } : "Give a commit hash (7 to 64 hex characters).";
      }),
    current_view: async (_args, call) => {
      if (!call.origin?.session) return NO_PROJECT;
      const v = await host.view(call.origin.session);
      if (!v) return "The owner has no workspace view open in this conversation right now.";
      return {
        ...v,
        ...(call.origin.project !== v.project ? { note: "This is a different project from this conversation's." } : {}),
      };
    },
  };
}

export function agentTools(host: ToolHost): PluginToolSpec[] {
  const run = runners(host);
  return TOOL_SPECS.map((spec) => ({ ...spec, run: run[spec.name] }));
}

/** 视图页面报来的状态：外形不对的不收（后台和页面之间也当 unknown）。 */
export function readViewReport(raw: unknown): ViewReport | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const session = str(r.session);
  const view = r.view === "tree" || r.view === "preview" || r.view === "git" ? r.view : undefined;
  if (!session || !view) return undefined;
  if (r.active === false) {
    return { session, view, project: str(r.project) ?? "", active: false };
  }
  const project = str(r.project);
  if (!project) return undefined;
  // 行号要是「从第几行到第几行」：倒着的、不是正整数的都不收；路径、提交号有长度和样子的上限
  const lines =
    Array.isArray(r.lines) && r.lines.length === 2 && r.lines.every((n) => Number.isSafeInteger(n) && n >= 1) && r.lines[0] <= r.lines[1]
      ? (r.lines as [number, number])
      : undefined;
  const rawPath = str(r.path);
  const path = rawPath && rawPath.length <= 4096 ? rawPath : undefined;
  const rawOid = str(r.commitOid);
  const commitOid = rawOid && /^[0-9a-f]{7,64}$/i.test(rawOid) ? rawOid : undefined;
  const selection = typeof r.selection === "string" && r.selection ? r.selection.slice(0, 4000) : undefined;
  return {
    session,
    view,
    project,
    active: true,
    ...(path ? { path } : {}),
    ...(lines ? { lines } : {}),
    ...(selection ? { selection } : {}),
    ...(commitOid ? { commitOid } : {}),
  };
}
