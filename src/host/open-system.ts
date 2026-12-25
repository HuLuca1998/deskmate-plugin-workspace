import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ApiError, ERRORS } from "./errors.ts";
import { resolveInside } from "./paths.ts";

const execFileAsync = promisify(execFile);

export type SystemExec = (file: string, args: readonly string[]) => Promise<unknown>;

const defaultExec: SystemExec = (file, args) => execFileAsync(file, [...args], { timeout: 10_000 });

/**
 * 按当前操作系统拼出「用默认应用打开」或「在系统文件管理器中显示」的命令与参数。
 * 路径前加 `--`（macOS `open`），防止 `-` 开头的文件名被解析成选项。
 */
export function buildOpenCommand(
  mode: "open" | "reveal",
  absPath: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform === "darwin") {
    return {
      file: "open",
      args: mode === "reveal" ? ["-R", "--", absPath] : ["--", absPath],
    };
  }
  if (platform === "win32") {
    return mode === "reveal"
      ? { file: "explorer.exe", args: ["/select,", absPath] }
      : { file: "cmd.exe", args: ["/c", "start", "", absPath] };
  }
  return { file: "xdg-open", args: [absPath] };
}

/**
 * 「打开」就等于运行它、或者去打开它指着的别的东西的那些类型：终端脚本、应用包、自动化流程、安装包、
 * 位置文件（.webloc / .inetloc 可以指向任何地址）、Windows 的可执行与脚本。
 */
const RUNS_ON_OPEN = new Set([
  ".command", ".tool", ".terminal", ".app", ".workflow", ".action", ".scpt", ".scptd", ".jar",
  ".pkg", ".mpkg", ".webloc", ".inetloc", ".fileloc", ".url", ".desktop",
  ".exe", ".bat", ".cmd", ".com", ".ps1", ".vbs", ".lnk", ".msi", ".scr",
]);

/**
 * 「用默认应用打开」会不会变成运行它。项目里的文件有的是 agent 写的，一次误点不该跑起来：
 * 上面那些扩展名；没有扩展名又带可执行位的普通文件（macOS 会交给终端运行）。
 */
export function opensByRunning(name: string, entry: { isFile: boolean; mode: number }): boolean {
  const ext = path.extname(name).toLowerCase();
  if (RUNS_ON_OPEN.has(ext)) return true;
  return entry.isFile && ext === "" && (entry.mode & 0o111) !== 0;
}

/**
 * 用系统默认应用打开项目内的文件或目录（先校验真实路径未越界）。
 * 打开就等于运行的（opensByRunning）不打开，改成在访达里选中它，并在结果里带 revealed。
 */
export async function openWithDefault(
  rootReal: string,
  rel: string,
  opts?: { exec?: SystemExec; platform?: NodeJS.Platform },
): Promise<{ path: string; revealed?: true }> {
  const resolved = await resolveInside(rootReal, rel);
  let revealed = true;
  try {
    const s = await stat(resolved);
    revealed = opensByRunning(path.basename(resolved), { isFile: s.isFile(), mode: s.mode });
  } catch {
    // 看不出是什么：宁可只在访达里选中
  }
  const cmd = buildOpenCommand(revealed ? "reveal" : "open", resolved, opts?.platform);
  try {
    await (opts?.exec ?? defaultExec)(cmd.file, cmd.args);
  } catch {
    throw new ApiError(ERRORS.internal, { path: rel });
  }
  return { path: resolved, ...(revealed ? { revealed } : {}) };
}

/** 在访达（或系统文件管理器）中显示项目内的文件或目录。 */
export async function revealInFinder(
  rootReal: string,
  rel: string,
  opts?: { exec?: SystemExec; platform?: NodeJS.Platform },
): Promise<{ path: string }> {
  const resolved = await resolveInside(rootReal, rel);
  const cmd = buildOpenCommand("reveal", resolved, opts?.platform);
  try {
    await (opts?.exec ?? defaultExec)(cmd.file, cmd.args);
  } catch {
    throw new ApiError(ERRORS.internal, { path: rel });
  }
  return { path: resolved };
}
