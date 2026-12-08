import type { OpenTarget, PluginToolSpec, ToolCallInfo } from "../sdk/deskmate.ts";

/**
 * 给 agent 的工具（Deskmate adr-022 §4）。这里只有纯逻辑：参数怎么读、变成什么打开目标、回什么话；
 * 真正去打开的那一下由 main.ts 注入，测试不用起宿主。
 * 话是写给模型看的：成功说清开了什么，失败说清为什么、该让主人做什么。
 */

/** 主人现在看着什么：页面经 ctx.broadcast("view") 报给后台 */
export interface ViewState {
  page: "files" | "git";
  project: string;
  projectName?: string;
  path?: string;
  /** 预览里看得见的行（从 1 数） */
  lines?: [first: number, last: number];
  selection?: string;
}

export interface ToolHost {
  open(target: OpenTarget, session: string | undefined): Promise<OpenTarget>;
  /** 项目里有没有这个文件；查不了（没授权、出错）回 undefined */
  exists(project: string, path: string): Promise<boolean | undefined>;
  view(): ViewState | undefined;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const NO_PROJECT =
  "Not called from a Deskmate conversation, so there is no project to open this in. Ask the owner to open it from a conversation.";

function failure(err: unknown): string {
  const e = err as { code?: number; message?: string } | null;
  if (e?.code === 40303)
    return "The owner has not allowed the Workspace plugin to read this project yet. Ask them to open the Files page in Deskmate and allow it, then try again.";
  if (e?.code === 40001) return "That target is not valid for this project (a path outside the project root, or a malformed value), so it cannot be shown.";
  return `Could not open it: ${e?.message ?? String(err)}`;
}

async function show(host: ToolHost, call: ToolCallInfo, make: (project: string) => OpenTarget | string): Promise<string> {
  if (!call.origin) return NO_PROJECT;
  const target = make(call.origin.project);
  if (typeof target === "string") return target;
  try {
    const opened = await host.open(target, call.origin.session);
    // 面板开了不等于主人看到了内容：文件不在就照实说，别让模型以为已经给看了
    if (opened.kind === "file" && (await host.exists(opened.project, opened.path)) === false)
      return `There is no file at ${opened.path} in this project. Check the path (list the directory with your own tools) and try again.`;
    const what = "path" in opened ? opened.path : "oid" in opened ? opened.oid : opened.name;
    const line = opened.kind === "file" && opened.line ? ` at line ${opened.line}` : "";
    return `Shown to the owner beside the conversation: ${what}${line}. They can see it now; do not paste its contents.`;
  } catch (err) {
    return failure(err);
  }
}

const PATH = { type: "string", description: "Path inside the conversation's project (relative, or absolute under the project root)." };

export function agentTools(host: ToolHost): PluginToolSpec[] {
  return [
    {
      name: "open_file",
      title: "在右侧打开文件",
      description:
        "Show a file to the owner in the Deskmate workbench beside this conversation (rendered preview, optionally scrolled to a line). Call it when the owner asks to see, open, preview or look at a file or document, or right after you create or finish a document they will want to read. Do NOT call it to read a file yourself: use your own file tools for that.",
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
      title: "在右侧看改动",
      description:
        "Show the owner the uncommitted Git changes of one file (working tree vs HEAD) beside this conversation. Call it when the owner asks what changed in a file, or to review an edit you just made.",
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
      title: "在右侧看提交",
      description: "Show the owner one Git commit (its message and changed files) beside this conversation.",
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
        "What the owner is looking at in the Deskmate workbench right now: project, file, visible line range and selected text. Call it when the owner says \"this file\", \"this part\", \"what I'm looking at\" or \"the selection\" without naming a path.",
      effect: "read",
      run: (_args, call) => {
        const v = host.view();
        if (!v) return "The owner has no file open in the workbench right now.";
        return {
          ...v,
          ...(call.origin && call.origin.project !== v.project ? { note: "This is a different project from this conversation's." } : {}),
        };
      },
    },
  ];
}

/** 页面报来的状态：外形不对的不收（后台和页面之间也当 unknown） */
export function readView(raw: unknown): ViewState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const project = str(r.project);
  if (!project || (r.page !== "files" && r.page !== "git")) return undefined;
  const lines =
    Array.isArray(r.lines) && r.lines.length === 2 && r.lines.every((n) => Number.isInteger(n) && n >= 1)
      ? (r.lines as [number, number])
      : undefined;
  const projectName = str(r.projectName);
  const path = str(r.path);
  const selection = typeof r.selection === "string" && r.selection ? r.selection.slice(0, 4000) : undefined;
  return {
    page: r.page,
    project,
    ...(projectName ? { projectName } : {}),
    ...(path ? { path } : {}),
    ...(lines ? { lines } : {}),
    ...(selection ? { selection } : {}),
  };
}
