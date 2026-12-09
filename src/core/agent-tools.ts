import type { OpenTarget, PluginToolSpec, ToolCallInfo } from "../sdk/deskmate.ts";
import { MAX_PERSISTED_SESSIONS, type SessionViewId } from "./session-state.ts";

/**
 * 给 agent 的工具（Deskmate adr-022 §4 & adr-023 会话工作台）。
 * 后台按 session 分别记每个对话里各视图报来的状态，current_view 只回答调用它的那个对话。
 */

/** 某个视图页面经 ctx.broadcast("view") 报给后台的当前状态 */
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
  /** 项目里有没有这个文件；查不了（没授权、出错）回 undefined */
  exists(project: string, path: string): Promise<boolean | undefined>;
  /** 读取指定对话当前正在看的视图状态 */
  view(session: string | undefined): ViewState | undefined;
}

/** 按 session 追踪每个对话里 preview / git / tree 的活跃状态，最多保留 50 个对话。 */
export class SessionViewRegistry {
  private readonly sessions = new Map<string, { updatedAt: number; views: Partial<Record<SessionViewId, ViewState>> }>();

  update(report: ViewReport | undefined, nowMs = Date.now()): void {
    if (!report) return;
    let bucket = this.sessions.get(report.session);
    if (!report.active) {
      if (!bucket) return;
      delete bucket.views[report.view];
      if (Object.keys(bucket.views).length === 0) this.sessions.delete(report.session);
      return;
    }
    if (!bucket) {
      bucket = { updatedAt: nowMs, views: {} };
      this.sessions.set(report.session, bucket);
    }
    bucket.updatedAt = nowMs;
    bucket.views[report.view] = {
      session: report.session,
      view: report.view,
      project: report.project,
      ...(report.path ? { path: report.path } : {}),
      ...(report.lines ? { lines: report.lines } : {}),
      ...(report.selection ? { selection: report.selection } : {}),
      ...(report.commitOid ? { commitOid: report.commitOid } : {}),
    };
    this.prune();
  }

  /** 返回调用方对话最主要的在看内容：有选区/文件的预览优先，其次 Git，其次文件树。 */
  get(session: string | undefined): ViewState | undefined {
    if (!session) return undefined;
    const bucket = this.sessions.get(session);
    if (!bucket) return undefined;
    const { preview, git, tree } = bucket.views;
    if (preview?.selection) return preview;
    if (git?.selection) return git;
    if (preview?.path) return preview;
    if (git?.commitOid || git?.path) return git;
    return preview ?? git ?? tree;
  }

  size(): number { return this.sessions.size; }

  private prune(): void {
    if (this.sessions.size <= MAX_PERSISTED_SESSIONS) return;
    const oldest = [...this.sessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [k] of oldest.slice(0, this.sessions.size - MAX_PERSISTED_SESSIONS)) {
      this.sessions.delete(k);
    }
  }
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const NO_PROJECT =
  "Not called from a Deskmate conversation, so there is no project to open this in. Ask the owner to open it from a conversation.";

function failure(err: unknown): string {
  const e = err as { code?: number; message?: string } | null;
  if (e?.code === 40303)
    return "The owner has not allowed the Workspace plugin to read this project yet. Ask them to open any Workspace view in this conversation and allow read-only access, then try again.";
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

export function agentTools(host: ToolHost): PluginToolSpec[] {
  return [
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
      run: (args, call) =>
        show(host, call, (project) => {
          const path = str(args.path);
          if (!path) return "Give the file's path.";
          // 模型常把数字传成字符串："12" 也认
          const n = typeof args.line === "string" && /^\d+$/.test(args.line) ? Number(args.line) : args.line;
          const line = typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : undefined;
          return { kind: "file", project, path, ...(line ? { line } : {}) };
        }),
    },
    {
      name: "show_changes",
      title: "在预览视图看改动",
      description:
        "Show the owner the uncommitted Git changes of one file (working tree vs HEAD) in this conversation's Preview view. Call it when the owner asks what changed in a file, or to review an edit you just made.",
      effect: "local",
      inputSchema: { type: "object", properties: { path: PATH }, required: ["path"] },
      run: (args, call) =>
        show(host, call, (project) => {
          const path = str(args.path);
          return path ? { kind: "gitDiff", project, path } : "Give the changed file's path.";
        }),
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
      run: (args, call) =>
        show(host, call, (project) => {
          const oid = str(args.oid)?.toLowerCase();
          return oid && /^[0-9a-f]{7,64}$/.test(oid) ? { kind: "commit", project, oid } : "Give a commit hash (7 to 64 hex characters).";
        }),
    },
    {
      name: "current_view",
      title: "主人正在看什么",
      description:
        "What the owner is looking at in THIS conversation's workbench right now: view, project, file, visible line range and selected text. Call it when the owner says \"this file\", \"this part\", \"what I'm looking at\" or \"the selection\" without naming a path.",
      effect: "read",
      run: (_args, call) => {
        if (!call.origin?.session) return NO_PROJECT;
        const v = host.view(call.origin.session);
        if (!v) return "The owner has no workspace view open in this conversation right now.";
        return {
          ...v,
          ...(call.origin.project !== v.project ? { note: "This is a different project from this conversation's." } : {}),
        };
      },
    },
  ];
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
  const lines =
    Array.isArray(r.lines) && r.lines.length === 2 && r.lines.every((n) => Number.isInteger(n) && n >= 1)
      ? (r.lines as [number, number])
      : undefined;
  const path = str(r.path);
  const commitOid = str(r.commitOid);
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
