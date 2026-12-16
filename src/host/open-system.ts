import { execFile } from "node:child_process";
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

/** 用系统默认应用打开项目内的文件或目录（先校验真实路径未越界）。 */
export async function openWithDefault(
  rootReal: string,
  rel: string,
  opts?: { exec?: SystemExec; platform?: NodeJS.Platform },
): Promise<{ path: string }> {
  const resolved = await resolveInside(rootReal, rel);
  const cmd = buildOpenCommand("open", resolved, opts?.platform);
  try {
    await (opts?.exec ?? defaultExec)(cmd.file, cmd.args);
  } catch {
    throw new ApiError(ERRORS.internal, { path: rel });
  }
  return { path: resolved };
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
