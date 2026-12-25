import { realpath } from "node:fs/promises";
import path from "node:path";
import { ApiError, ERRORS } from "./errors.ts";
import {
  parseLog,
  parseNumstat,
  parseRefs,
  parseStashes,
  parseStatus,
  parseWorktrees,
} from "./git-parse.ts";
import { runGit, wholeRecords } from "./git-run.ts";
import { BRANCH } from "./git-write.ts";
import { fileError, relativePath } from "./paths.ts";

/** 项目根与 worktree、共用元数据的真实路径。只在宿主里用，不出宿主（给插件的是 `repoView`） */
export interface RepoInfo {
  root: string;
  toplevel: string;
  gitDir: string;
  commonDir: string;
  subdir: boolean;
  linked: boolean;
}
/** 给插件看的仓库信息：只有两个判断，不带本机的绝对路径（adr-020 §2.4） */
export function repoView(r: RepoInfo): { subdir: boolean; linked: boolean } {
  return { subdir: r.subdir, linked: r.linked };
}
/** 项目是仓库的子目录时，它在仓库里的前缀（`sub/`）；项目就是仓库根时是空串 */
function prefixOf(r: RepoInfo): string {
  return r.subdir
    ? `${path.relative(r.toplevel, r.root).split(path.sep).join("/")}/`
    : "";
}
/** 给插件看的一个工作树 */
type Worktree = Omit<
  ReturnType<typeof parseWorktrees>[number],
  "path"
> & {
  name: string;
  current: boolean;
};
interface GitReaderOptions {
  git?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}
/** 提交号：7 到 64 位十六进制（sha256 仓库是 64 位）。别的写法（分支名、HEAD~1、带横杠的）一律不收，免得变成选项或别的引用 */
const COMMIT = /^[0-9a-f]{7,64}$/;

/** 「这个提交在哪些分支里」最多列多少个 */
export const COMMIT_BRANCHES_MAX = 50;

/** 看一次提交的改动的公共参数：不出提交说明，合并提交按第一个父提交比，不跑仓库配置里的外部程序 */
function showCommit(commit: string): string[] {
  if (!COMMIT.test(commit))
    throw new ApiError(ERRORS.invalid, { field: "commit" });
  return [
    "show",
    "--format=",
    "--diff-merges=first-parent",
    "--no-ext-diff",
    "--no-textconv",
    "--relative",
  ];
}

/** 只提供具体的只读操作，不向外部暴露任意 git 参数。 */
export class GitReader {
  private options: GitReaderOptions;
  constructor(o: GitReaderOptions) {
    this.options = o;
  }
  /** 同样的读取器，但这个信号一响，它起的 git 进程全部杀掉（撤销授权、调用方走了） */
  withSignal(signal: AbortSignal): GitReader {
    return new GitReader({ ...this.options, signal });
  }
  private async query(r: RepoInfo, args: string[], whole = false) {
    if (whole && r.subdir) throw new ApiError(ERRORS.gitNotRepo);
    const out = await runGit("query", args, { ...this.options, cwd: r.root });
    // 输出被截断时最后一条记录是半截的，拿去解析会得到错的引用、提交：宁可说太大
    if (out.truncated) throw new ApiError(ERRORS.tooLarge);
    return out.stdout;
  }
  /** 同时来的几次查询（status + 两次 numstat）共用一次读配置；不留结果，下一轮照样现读 */
  private filterReads = new Map<string, Promise<[string, string][]>>();
  private filterConfig(r: RepoInfo): Promise<[string, string][]> {
    let reading = this.filterReads.get(r.root);
    if (!reading) {
      reading = this.readFilterConfig(r).finally(() =>
        this.filterReads.delete(r.root),
      );
      this.filterReads.set(r.root, reading);
    }
    return reading;
  }
  private async readFilterConfig(r: RepoInfo): Promise<[string, string][]> {
    let stdout: Buffer;
    try {
      const result = await runGit(
        "query",
        ["config", "--null", "--get-regexp", "^filter\\."],
        { ...this.options, cwd: r.root },
      );
      if (result.truncated)
        throw new ApiError(ERRORS.gitFailed, {
          detail: "Filter configuration exceeded the output limit.",
        });
      stdout = result.stdout;
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.def === ERRORS.gitFailed &&
        error.params.exitCode === 1
      )
        return [];
      throw error;
    }
    const names = new Set<string>();
    for (const record of stdout.toString().split("\0")) {
      // --null 配置输出是 key\nvalue\0；变量值本身也允许包含换行。
      const key = record.split("\n", 1)[0] ?? "";
      const first = key.indexOf(".");
      const last = key.lastIndexOf(".");
      if (first !== -1 && last > first + 1)
        names.add(key.slice(first + 1, last));
    }
    const config: [string, string][] = [];
    for (const name of names) {
      for (const variable of ["clean", "smudge", "process"])
        config.push([`filter.${name}.${variable}`, ""]);
      config.push([`filter.${name}.required`, "false"]);
    }
    return config;
  }
  /** 一次 rev-parse 找到三个根，避免假设 .git 是目录。 */
  async repo(rootReal: string): Promise<RepoInfo> {
    let output: Buffer;
    try {
      output = (
        await runGit(
          "query",
          [
            "rev-parse",
            "--show-toplevel",
            "--absolute-git-dir",
            "--path-format=absolute",
            "--git-common-dir",
          ],
          { ...this.options, cwd: rootReal },
        )
      ).stdout;
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.def === ERRORS.gitFailed &&
        /not a git repository|must be run in a work tree/.test(
          String(error.params.detail),
        )
      )
        throw new ApiError(ERRORS.gitNotRepo);
      throw error;
    }
    const lines = output.toString().trimEnd().split("\n");
    if (lines.length !== 3) throw new ApiError(ERRORS.gitNotRepo);
    try {
      const [root, toplevel, gitDir, commonDir] = await Promise.all(
        [rootReal, ...lines].map((p) => realpath(p)),
      );
      if (!root || !toplevel || !gitDir || !commonDir)
        throw new ApiError(ERRORS.gitNotRepo);
      return {
        root,
        toplevel,
        gitDir,
        commonDir,
        subdir: toplevel !== root,
        linked: gitDir !== commonDir,
      };
    } catch (error) {
      throw fileError(error, rootReal);
    }
  }
  /** 目录内工作区状态；路径一律相对项目根（status 自己印的是相对仓库根的，这里去掉前缀）。 */
  async status(r: RepoInfo): Promise<ReturnType<typeof parseStatus>> {
    const config = await this.filterConfig(r);
    const run = (untracked: "all" | "normal") =>
      runGit(
        "query",
        [
          "status",
          "--porcelain=v2",
          "--branch",
          "-z",
          `--untracked-files=${untracked}`,
          // 子模块只比指针、不进去查：进去就是在子模块目录里再跑一遍 git，它自己配置里的过滤器不在置空表里
          "--ignore-submodules=dirty",
          ...(r.subdir ? ["--", "."] : []),
        ],
        { ...this.options, cwd: r.root, config },
      );
    // 没跟踪的文件多到输出被截断（没忽略的 node_modules、产物目录）：退到只列目录再来一次，还不行才说太大
    let out = await run("all");
    if (out.truncated) out = await run("normal");
    if (out.truncated) throw new ApiError(ERRORS.tooLarge);
    const status = parseStatus(out.stdout);
    const prefix = prefixOf(r);
    if (!prefix) return status;
    const files = status.files.flatMap((file) => {
      if (!file.path.startsWith(prefix)) return [];
      const { origPath, ...rest } = file;
      return [
        {
          ...rest,
          path: file.path.slice(prefix.length),
          // 从项目外面改名进来的：外面的路径不给，当成没有改名前路径
          ...(origPath?.startsWith(prefix)
            ? { origPath: origPath.slice(prefix.length) }
            : {}),
        },
      ];
    });
    return { ...status, files };
  }
  /** HEAD 指着的提交在不在：刚 git init、还没有提交的仓库没有 */
  private async hasHead(r: RepoInfo): Promise<boolean> {
    try {
      await runGit(
        "query",
        ["rev-parse", "--verify", "-q", "--end-of-options", "HEAD^{commit}"],
        { ...this.options, cwd: r.root },
      );
      return true;
    } catch (error) {
      // 退出码 1 是「没有这个提交」；别的（超时、git 起不来）不当成空仓库
      return !(
        error instanceof ApiError &&
        error.def === ERRORS.gitFailed &&
        error.params.exitCode === 1
      );
    }
  }
  /**
   * 整仓库的提交历史。ref 只收三样：HEAD、提交号、照 git 规矩合法的分支名（「功能/登录」「fix#12」都算）；
   * HEAD~1、a..b、@{u} 这类写法不收。后面跟着 --end-of-options，不会变成选项。
   */
  async log(
    r: RepoInfo,
    o?: { ref?: string; skip?: number; limit?: number },
  ): Promise<ReturnType<typeof parseLog>> {
    if (r.subdir) throw new ApiError(ERRORS.gitNotRepo);
    if (
      o?.ref !== undefined &&
      o.ref !== "HEAD" &&
      !COMMIT.test(o.ref) &&
      !BRANCH.test(o.ref)
    )
      throw new ApiError(ERRORS.invalid, { field: "ref" });
    const limit = o?.limit ?? 50;
    const skip = o?.skip ?? 0;
    if (!Number.isInteger(limit) || limit < 1)
      throw new ApiError(ERRORS.invalid, { field: "limit" });
    if (!Number.isInteger(skip) || skip < 0)
      throw new ApiError(ERRORS.invalid, { field: "skip" });
    let out: Buffer;
    try {
      out = await this.query(
        r,
        [
          "log",
          "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x1e",
          `--max-count=${Math.min(limit, 200)}`,
          `--skip=${skip}`,
          "--end-of-options",
          ...(o?.ref ? [o.ref] : []),
        ],
        true,
      );
    } catch (error) {
      // 还没有提交的新仓库：git log 是出错（does not have any commits yet），这里回空列表，和 status、refs 一个口径
      if (
        error instanceof ApiError &&
        error.def === ERRORS.gitFailed &&
        (o?.ref === undefined || o.ref === "HEAD") &&
        !(await this.hasHead(r))
      )
        return [];
      throw error;
    }
    return parseLog(out);
  }
  /** 分支及跟踪关系。 */
  async refs(r: RepoInfo): Promise<ReturnType<typeof parseRefs>> {
    return parseRefs(
      await this.query(
        r,
        [
          "for-each-ref",
          "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:track,nobracket)%00%(HEAD)%1e",
          "refs/heads",
          "refs/remotes",
        ],
        true,
      ),
    );
  }
  /** 工作树列表：只给目录名和「是不是项目所在的这一个」，不给别的工作树在本机的绝对路径。 */
  async worktrees(r: RepoInfo): Promise<Worktree[]> {
    const list = parseWorktrees(
      await this.query(r, ["worktree", "list", "--porcelain", "-z"], true),
    );
    return Promise.all(
      list.map(async ({ path: dir, ...rest }) => ({
        name: path.basename(dir),
        current:
          dir === r.toplevel ||
          (await realpath(dir).catch(() => "")) === r.toplevel,
        ...rest,
      })),
    );
  }
  /** stash 列表。 */
  async stashes(r: RepoInfo): Promise<ReturnType<typeof parseStashes>> {
    return parseStashes(
      await this.query(
        r,
        ["stash", "list", "--format=%gd%x00%H%x00%at%x00%gs%x1e"],
        true,
      ),
    );
  }
  /** 目录内增删行数，路径相对项目根（`--relative`）。输出太大被截断时丢掉最后那条半截的，别的照给 */
  async numstat(
    r: RepoInfo,
    o?: { staged?: boolean },
  ): Promise<ReturnType<typeof parseNumstat>> {
    return parseNumstat(
      wholeRecords(
        await runGit(
          "diff",
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            "--relative",
            "--ignore-submodules=dirty",
            ...(o?.staged ? ["--cached"] : []),
          ],
          { ...this.options, cwd: r.root, config: await this.filterConfig(r) },
        ),
        0,
      ),
    );
  }
  /**
   * 一次提交的详情：说明全文，和它在哪些分支里（最多列 COMMIT_BRANCHES_MAX 个，另给总数）。
   * 说明全文最多 64 KiB，超了截断。只给整仓库的项目。
   */
  async commit(r: RepoInfo, commit: string) {
    if (r.subdir) throw new ApiError(ERRORS.gitNotRepo);
    if (!COMMIT.test(commit))
      throw new ApiError(ERRORS.invalid, { field: "commit" });
    const shown = await runGit(
      "query",
      [
        "show",
        "-s",
        "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b",
        "--end-of-options",
        commit,
      ],
      { ...this.options, cwd: r.root, maxBytes: 64 * 1024 },
    );
    const [oid, parents, author, email, time, subject, ...body] = shown.stdout
      .toString()
      .split("\0");
    if (!oid || !/^\d+$/.test(time ?? ""))
      throw new ApiError(ERRORS.gitFailed, { detail: "unexpected output" });
    // 「在哪些分支里」单独兜错：分支很多、历史很长时这一步会超时，不能连说明也看不到
    // 用 for-each-ref 而不是 git branch --contains：后者会印出「(HEAD detached at …)」和 origin/HEAD 的短名 origin
    let branches: string[] = [];
    let branchesTotal = -1;
    try {
      branches = (
        await this.query(r, [
          "for-each-ref",
          "--format=%(refname)",
          `--contains=${oid}`,
          "refs/heads",
          "refs/remotes",
        ])
      )
        .toString()
        .split("\n")
        .flatMap((ref) =>
          ref.startsWith("refs/heads/")
            ? [ref.slice("refs/heads/".length)]
            : ref.startsWith("refs/remotes/") &&
                !/^refs\/remotes\/.*\/HEAD$/.test(ref)
              ? [ref.slice("refs/remotes/".length)]
              : [],
        );
      branchesTotal = branches.length;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
    }
    return {
      oid,
      parents: (parents ?? "").split(" ").filter(Boolean),
      author: author ?? "",
      email: email ?? "",
      time: Number(time),
      subject: subject ?? "",
      body: body.join("\0").trimEnd(),
      truncated: shown.truncated,
      branches: branches.slice(0, COMMIT_BRANCHES_MAX),
      /** -1：没查出来（超时、分支太多） */
      branchesTotal,
    };
  }
  /**
   * 某次提交改了哪些文件、各增删多少行。合并提交按第一个父提交比，
   * 第一个提交按「全是新增」算；和 log 一样只给整仓库的项目。
   */
  async commitFiles(
    r: RepoInfo,
    commit: string,
  ): Promise<ReturnType<typeof parseNumstat>> {
    if (r.subdir) throw new ApiError(ERRORS.gitNotRepo);
    const out = await runGit(
      "diff",
      [...showCommit(commit), "--numstat", "-z", "--end-of-options", commit],
      { ...this.options, cwd: r.root, config: await this.filterConfig(r) },
    );
    // 列表不全时不给半份：少了哪些文件主人看不出来
    if (out.truncated) throw new ApiError(ERRORS.tooLarge);
    return parseNumstat(out.stdout);
  }
  /**
   * 一个文件的补丁：工作区或暂存区对 HEAD 的；给了 commit 就是那次提交里的。
   * 已删除文件也可查看；路径只做字符串边界校验。
   * 改名的文件要连改名前的路径一起比（origPath）：只按新路径取，git 配不上对，整个文件会显示成「全是新增」。
   * 看某次提交时没给 origPath 的，补丁像是新文件就自己去那次提交的文件列表里找它是从哪儿改名来的。
   */
  async diff(
    r: RepoInfo,
    rel: string,
    o?: {
      staged?: boolean;
      commit?: string;
      origPath?: string;
      maxBytes?: number;
    },
  ): Promise<{ patch: string; truncated: boolean }> {
    const normalized = relativePath(rel);
    const commit = o?.commit;
    if (commit !== undefined && r.subdir) throw new ApiError(ERRORS.gitNotRepo);
    const config = await this.filterConfig(r);
    const run = async (orig?: string) => {
      const result = await runGit(
        "diff",
        [
          ...(commit === undefined
            ? [
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                // 补丁头里的路径也相对项目根，和 status、numstat 一个口径
                "--relative",
                "--ignore-submodules=dirty",
                ...(o?.staged ? ["--cached"] : []),
                ...(orig === undefined ? [] : ["-M"]),
              ]
            : [
                ...showCommit(commit),
                ...(orig === undefined ? [] : ["-M"]),
                "--end-of-options",
                commit,
              ]),
          "--",
          ...(orig === undefined ? [] : [orig]),
          normalized,
        ],
        {
          ...this.options,
          cwd: r.root,
          config,
          maxBytes: o?.maxBytes ?? 1024 ** 2,
        },
      );
      return { patch: result.stdout.toString(), truncated: result.truncated };
    };
    if (o?.origPath !== undefined) return run(relativePath(o.origPath));
    const plain = await run();
    if (commit === undefined || !/^new file mode /m.test(plain.patch.slice(0, 2048)))
      return plain;
    const from = (await this.commitFiles(r, commit).catch(() => [])).find(
      (file) => file.path === normalized,
    )?.origPath;
    return from === undefined ? plain : run(relativePath(from));
  }
}
