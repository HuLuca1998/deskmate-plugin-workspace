import { spawn } from "node:child_process";
import { ApiError, ERRORS } from "./errors.ts";

/** git 子进程的受控运行参数。 */
export interface GitRunOptions {
  cwd: string;
  git?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  config?: readonly [string, string][];
}
/** 保留主人的普通配置，清除调用方的 git 重定向和执行环境。 */
export function gitEnv(
  base: NodeJS.ProcessEnv,
  config?: readonly [string, string][],
): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of Object.keys(env))
    if (key.startsWith("GIT_")) delete env[key];
  if (config) {
    env.GIT_CONFIG_COUNT = String(config.length);
    config.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
  }
  // 「不是仓库」这类判断靠 git 的英文原文；带翻译的 git 在中文环境里印的是译文，文件树和 Git 视图就进不了
  // 「不是仓库」的空态。只把消息固定成英文：LC_ALL 会连消息一起盖住，拆成只管字符的 LC_CTYPE
  if (env.LC_ALL !== undefined) {
    env.LC_CTYPE ??= env.LC_ALL;
    delete env.LC_ALL;
  }
  delete env.LANGUAGE;
  return {
    ...env,
    LC_MESSAGES: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    SSH_ASKPASS: "/usr/bin/false",
    GIT_OPTIONAL_LOCKS: "0",
  };
}
/** 联网的 git（更新、推送，adr-025）等得久一些 */
const WRITE_TIMEOUT_MS = 120_000;

/**
 * 无 shell、限时限量运行 git；diff 调用必须显式禁用外部程序。
 * write 是会改仓库或连远端的那几样（adr-025）：限时放长，并关掉 ext 传输（它等于执行命令）。
 */
export async function runGit(
  kind: "query" | "diff" | "write",
  args: readonly string[],
  o: GitRunOptions,
): Promise<{ stdout: Buffer; truncated: boolean }> {
  if (
    kind === "diff" &&
    (!args.includes("--no-ext-diff") || !args.includes("--no-textconv"))
  )
    throw new Error("diff requires --no-ext-diff and --no-textconv");
  o.signal?.throwIfAborted();
  const prefix = [
    "--no-pager",
    "--literal-pathspecs",
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "color.ui=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "log.showSignature=false",
    ...(kind === "write" ? ["-c", "protocol.ext.allow=never"] : []),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(o.git ?? "git", [...prefix, ...args], {
      cwd: o.cwd,
      env: gitEnv(o.env ?? process.env, o.config),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let settled = false;
    const maxBytes = o.maxBytes ?? 8 * 1024 ** 2;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", abort);
      if (error !== undefined) reject(error);
      else resolve({ stdout: Buffer.concat(chunks, size), truncated });
    };
    const abort = () => {
      child.kill("SIGKILL");
      finish(o.signal?.reason);
    };
    const timer = setTimeout(
      () => {
        child.kill("SIGKILL");
        finish(new ApiError(ERRORS.gitTimeout));
      },
      o.timeoutMs ?? (kind === "write" ? WRITE_TIMEOUT_MS : 10000),
    );
    o.signal?.addEventListener("abort", abort, { once: true });
    if (o.signal?.aborted) abort();
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || truncated) return;
      const remaining = Math.max(0, maxBytes - size);
      chunks.push(chunk.subarray(0, remaining));
      size += Math.min(remaining, chunk.length);
      if (chunk.length > remaining) {
        truncated = true;
        child.kill("SIGKILL");
        finish();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-16384);
    });
    child.on("error", (error) =>
      finish(
        new ApiError(ERRORS.gitFailed, { detail: error.message.slice(0, 200) }),
      ),
    );
    child.on("close", (code) => {
      if (code === 0 || truncated) finish();
      else
        finish(
          new ApiError(ERRORS.gitFailed, {
            exitCode: code ?? -1,
            detail: gitErrorDetail(stderr.toString()),
          }),
        );
    });
  });
}

/**
 * 输出被截断时最后一条记录是半截的（半个路径、半句说明）：按记录分隔符把它切掉，前面完整的照用。
 * 没截断原样返回。
 */
export function wholeRecords(
  out: { stdout: Buffer; truncated: boolean },
  separator: number,
): Buffer {
  if (!out.truncated) return out.stdout;
  return out.stdout.subarray(0, out.stdout.lastIndexOf(separator) + 1);
}

/**
 * 从 git 的报错输出里挑给主人看的那一句。以前取最后一行，推送被拒时最后一行是
 * 「hint: See the 'Note about fast-forwards' …」这种提示，真正的原因（! [rejected]、fatal:、error:）在前面。
 * 先找说原因的行，没有再退到最后一行不是 hint 的。
 */
export function gitErrorDetail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const cause =
    lines.find((l) => /^(fatal|error):/i.test(l)) ??
    lines.find((l) => /^!\s*\[/.test(l)) ??
    lines.findLast((l) => !/^hint:/i.test(l)) ??
    lines.at(-1) ??
    "";
  return cause.slice(0, 200);
}
