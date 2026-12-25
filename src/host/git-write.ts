import { createHash } from "node:crypto";
import { ApiError, ERRORS } from "./errors.ts";
import type { RepoInfo } from "./git.ts";
import { parseLog, parseNumstat } from "./git-parse.ts";
import { runGit, wholeRecords } from "./git-run.ts";

/**
 * Git 写操作第一批（docs/adr-025-Git写操作第一批.md）：更新（只快进）、推送、强制推送。
 * 和只读那边一样只有具体操作，没有通用的「跑 git」；联网之前先查仓库自己的配置里有没有能执行程序的东西。
 * 推送分两步：先出预览（锁住本地和远端各指着哪个提交），主人在插件的确认框里点了，再照预览推。
 */

/** 分支名：放在 refs/heads/ 后面用，不许变成选项、不许跳出去 */
// 照 git 自己的规矩（check-ref-format）：不许空白、~ ^ : ? * [ \\ 和控制字符，不许 ..、//、@{，不以 / 或 .lock 结尾，每一段不以 . 开头。
// 以前只认英文数字和 . _ / -，「功能/登录」「fix#12」这样合法的分支名更新、推送都被拒
export const BRANCH =
  /^(?!-)(?!\.)(?!.*\.\.)(?!.*\/\/)(?!.*\/\.)(?!.*@\{)(?!.*\/$)(?!.*\.lock$)[^\s~^:?*[\\\x00-\x1f\x7f]{1,200}$/;
const OID = /^[0-9a-f]{40,64}$/;
/** 空树：第一次推一个全新的仓库时，「改了哪些文件」对着它比 */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export const PUSH_COMMITS_MAX = 200;
export const PUSH_FILES_MAX = 2000;

/**
 * 仓库自己的配置里哪一项会让联网变成「执行程序」或把远端换掉（adr-025 §4）。
 * touchesFiles：这次操作会动工作区的文件（快进当前分支），过滤器也算。
 * 回第一个撞上的配置名；都没有回 undefined。纯函数。
 */
export function riskyConfig(
  entries: readonly (readonly [string, string])[],
  touchesFiles: boolean,
): string | undefined {
  for (const [key, value] of entries) {
    const k = key.toLowerCase();
    if (
      /^core\.(sshcommand|gitproxy|askpass)$/.test(k) ||
      /^credential\.(.*\.)?helper$/.test(k) ||
      /^remote\..*\.(uploadpack|receivepack|vcs|proxy)$/.test(k) ||
      /^url\..*\.(insteadof|pushinsteadof)$/.test(k) ||
      /^protocol\./.test(k) ||
      (touchesFiles && /^filter\./.test(k))
    )
      return key;
    // 传输助手：ext::命令、<助手>::地址
    if (/^remote\..*\.(url|pushurl)$/.test(k) && /^[a-z0-9+.-]+::/i.test(value))
      return key;
  }
  return undefined;
}

/** 推送地址可能带令牌：计划落盘时只存它的摘要（插件接口 3.0，计划在 cacheDir 里），确认时拿现读的比 */
export function pushUrlDigest(url: string): string {
  return url.startsWith("sha256:") ? url : `sha256:${createHash("sha256").update(url).digest("hex")}`;
}

export interface PushPlan {
  branch: string;
  remote: string;
  remoteBranch: string;
  pushUrl: string;
  /** 这个分支本来就有上游；没有的话推成功后设上 */
  tracked: boolean;
  localOid: string;
  /** 远端分支现在指着的提交；null 是远端还没有这个分支 */
  remoteOid: string | null;
  ahead: ReturnType<typeof parseLog>;
  aheadTotal: number;
  behind: number;
  files: ReturnType<typeof parseNumstat>;
  filesTotal: number;
}

export type UpdateResult =
  | { status: "updated"; from: string; to: string }
  | { status: "upToDate" | "diverged" | "noUpstream" | "checkedOutElsewhere" };

export type PushResult =
  | { status: "pushed" | "forced" }
  /** 确认之后本地分支、远端引用或目标变了：预览作废 */
  | { status: "stale" }
  /** 远端拒绝推送，例如本地分支落后时的普通推送。 */
  | { status: "rejected"; detail: string };

interface GitWriterOptions {
  git?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export class GitWriter {
  private options: GitWriterOptions;
  /** 同一个仓库的写操作排队：一次只跑一个 */
  private queues: Map<string, Promise<unknown>>;
  constructor(options: GitWriterOptions = {}, queues = new Map<string, Promise<unknown>>()) {
    this.options = options;
    this.queues = queues;
  }

  /** 同一个排队表，但这个信号一响（命令超时），它起的 git 进程全部杀掉 */
  withSignal(signal: AbortSignal): GitWriter {
    return new GitWriter({ ...this.options, signal }, this.queues);
  }

  /** 更新：取远端的新提交，本地只做快进 */
  update(r: RepoInfo, branch: string): Promise<UpdateResult> {
    return this.queued(r, async () => {
      const up = await this.upstream(r, branch);
      if (!up.tracked) return { status: "noUpstream" };
      const current = (await this.currentBranch(r)) === branch;
      await this.guard(r, current);
      const remoteRef = `refs/remotes/${up.remote}/${up.remoteBranch}`;
      await this.run(r, [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--end-of-options",
        up.remote,
        `+refs/heads/${up.remoteBranch}:${remoteRef}`,
      ]);
      const from = await this.oid(r, `refs/heads/${branch}`);
      const to = await this.oid(r, remoteRef);
      if (!from || !to || from === to || (await this.ancestor(r, to, from)))
        return { status: "upToDate" };
      if (!(await this.ancestor(r, from, to))) return { status: "diverged" };
      if (current) {
        // 当前分支：连工作区一起快进。有没提交的改动挡着时 git 自己会拒，原样报出去
        // 仓库配了 merge.verifySignatures 也不验：验签会去执行 gpg.program
        await this.run(r, [
          "merge",
          "--ff-only",
          "--no-verify-signatures",
          "--end-of-options",
          to,
        ]);
      } else {
        // 别的工作树签出着它：只挪引用会让那边的工作区对不上，不动
        if (await this.checkedOut(r, branch))
          return { status: "checkedOutElsewhere" };
        await this.run(r, [
          "update-ref",
          "--end-of-options",
          `refs/heads/${branch}`,
          to,
          from,
        ]);
      }
      return { status: "updated", from, to };
    });
  }

  /** 推送的预览：问一次远端，锁住两边各指着哪个提交 */
  pushPlan(r: RepoInfo, branch: string): Promise<PushPlan> {
    return this.queued(r, async () => {
      const up = await this.upstream(r, branch);
      await this.guard(r, false);
      const localOid = await this.oid(r, `refs/heads/${branch}`);
      if (!localOid) throw new ApiError(ERRORS.invalid, { field: "branch" });
      const pushUrl = await this.pushUrl(r, up.remote);
      const remoteOid = await this.remoteHead(r, pushUrl, up.remoteBranch);
      // 远端那个提交本地还没有：取下来才算得出差多少
      if (remoteOid && !(await this.oid(r, `${remoteOid}^{commit}`)))
        await this.run(r, [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--end-of-options",
          pushUrl,
          `+refs/heads/${up.remoteBranch}:refs/remotes/${up.remote}/${up.remoteBranch}`,
        ]);
      // 远端还没有这个分支：只列别的远端分支上都没有的提交
      const not = remoteOid
        ? [`^${remoteOid}`]
        : ["--not", `--remotes=${up.remote}`];
      const range = [localOid, ...not];
      const count = async (args: string[]) =>
        Number(
          (await this.run(r, ["rev-list", "--count", ...args])).toString(),
        );
      const ahead = parseLog(
        await this.run(
          r,
          [
            "log",
            "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x1e",
            `--max-count=${PUSH_COMMITS_MAX}`,
            ...range,
          ],
          "write",
          0x1e,
        ),
      );
      const base = remoteOid
        ? ((await this.oid(r, undefined, [
            "merge-base",
            localOid,
            remoteOid,
          ])) ?? EMPTY_TREE)
        : (ahead.at(-1)?.parents[0] ?? EMPTY_TREE);
      const files = parseNumstat(
        await this.run(
          r,
          [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            base,
            localOid,
          ],
          "diff",
          0,
        ),
      );
      return {
        branch,
        ...up,
        pushUrl,
        localOid,
        remoteOid,
        ahead,
        aheadTotal: await count(range),
        behind: remoteOid ? await count([remoteOid, `^${localOid}`]) : 0,
        files: files.slice(0, PUSH_FILES_MAX),
        filesTotal: files.length,
      };
    });
  }

  /** 照预览推：本地分支不指着预览里那个提交了就作废；强推带着预览里远端的提交号当凭据 */
  push(r: RepoInfo, plan: PushPlan, force: boolean): Promise<PushResult> {
    return this.queued(r, async () => {
      if (
        !OID.test(plan.localOid) ||
        (plan.remoteOid && !OID.test(plan.remoteOid))
      )
        throw new ApiError(ERRORS.invalid, { field: "plan" });
      const up = await this.upstream(r, plan.branch);
      if (up.remote !== plan.remote || up.remoteBranch !== plan.remoteBranch)
        return { status: "stale" };
      await this.guard(r, false);
      if ((await this.oid(r, `refs/heads/${plan.branch}`)) !== plan.localOid)
        return { status: "stale" };
      const pushUrl = await this.pushUrl(r, up.remote);
      if (pushUrlDigest(pushUrl) !== pushUrlDigest(plan.pushUrl) ||
          await this.remoteHead(r, pushUrl, plan.remoteBranch) !== plan.remoteOid)
        return { status: "stale" };
      const target = `refs/heads/${plan.remoteBranch}`;
      try {
        await this.run(r, [
          "push",
          "--no-verify",
          "--no-recurse-submodules",
          // 仓库配了 push.gpgSign / push.followTags 也不照做：签名会去执行 gpg.program，followTags 会多推预览里没列的标签
          "--no-signed",
          "--no-follow-tags",
          // 不用裸的 --force：远端在确认之后又动过就让它拒掉（adr-020 §2.4）
          ...(force
            ? [`--force-with-lease=${target}:${plan.remoteOid ?? ""}`]
            : []),
          "--end-of-options",
          plan.remote,
          `${plan.localOid}:${target}`,
        ]);
      } catch (error) {
        // 远端不收某个引用时 git push 的退出码是 1；连不上、没权限是 128——那些照常当出错报
        if (error instanceof ApiError && error.params.exitCode === 1) {
          const latest = await this.remoteHead(r, pushUrl, plan.remoteBranch).catch(() => undefined);
          if (latest !== undefined && latest !== plan.remoteOid) return { status: "stale" };
          return {
            status: "rejected",
            detail: String(error.params.detail ?? ""),
          };
        }
        throw error;
      }
      if (!up.tracked) {
        const key = `branch.${plan.branch}`;
        // 已经推上去了：记上游这一步失败（配置文件锁着、只读）不能回头说成推送失败，下次照没设上游处理
        try {
          await this.run(r, ["config", `${key}.remote`, plan.remote]);
          await this.run(r, ["config", `${key}.merge`, target]);
        } catch {
          /* 见上 */
        }
      }
      return { status: force ? "forced" : "pushed" };
    });
  }

  private async pushUrl(r: RepoInfo, remote: string): Promise<string> {
    const urls = (await this.run(r, ["remote", "get-url", "--push", "--all", "--", remote]))
      .toString().trimEnd().split("\n");
    if (urls.length !== 1 || !urls[0])
      throw new ApiError(ERRORS.gitUnsafeConfig, { key: `remote.${remote}.pushurl`, reason: "pushUrls" });
    return urls[0];
  }

  private async remoteHead(r: RepoInfo, url: string, branch: string): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const out = await this.run(r, ["ls-remote", "--refs", "--end-of-options", url, ref]);
    for (const line of out.toString().split("\n")) {
      const [oid, name] = line.split("\t");
      if (name === ref && oid && OID.test(oid)) return oid;
    }
    return null;
  }

  /** 这个分支推到哪：有上游用上游；没有就是 origin 的同名分支。远端名只从仓库配置里来 */
  private async upstream(
    r: RepoInfo,
    branch: string,
  ): Promise<Pick<PushPlan, "remote" | "remoteBranch" | "tracked">> {
    if (r.subdir) throw new ApiError(ERRORS.gitNotRepo);
    if (!BRANCH.test(branch))
      throw new ApiError(ERRORS.invalid, { field: "branch" });
    const get = async (key: string) =>
      (await this.oid(r, undefined, ["config", "--get", key])) ?? "";
    const remote = await get(`branch.${branch}.remote`);
    const merge = await get(`branch.${branch}.merge`);
    // 上游分支名来自仓库配置，要拼进 refspec：带冒号、星号的会改掉 refspec 的意思，不合规矩就当没设上游
    const tracked =
      BRANCH.test(remote) &&
      remote !== "." &&
      merge.startsWith("refs/heads/") &&
      BRANCH.test(merge.slice("refs/heads/".length));
    const name = tracked ? remote : "origin";
    if (!(await get(`remote.${name}.url`)))
      throw new ApiError(ERRORS.gitFailed, { detail: `no remote "${name}"` });
    return {
      remote: name,
      remoteBranch: tracked ? merge.slice("refs/heads/".length) : branch,
      tracked,
    };
  }

  /** 联网之前：仓库自己的配置里有能执行程序、改远端的就不做（adr-025 §4） */
  private async guard(r: RepoInfo, touchesFiles: boolean): Promise<void> {
    const entries: [string, string][] = [];
    for (const scope of ["--local", "--worktree"]) {
      let out: Buffer;
      try {
        out = await this.run(r, ["config", scope, "--includes", "--null", "--list"], "query");
      } catch (error) {
        // 配置大到读不全：没读到的那一段里可能就有能执行程序的项，不放行
        if (error instanceof ApiError && error.def === ERRORS.tooLarge)
          throw new ApiError(ERRORS.gitUnsafeConfig, { key: `config ${scope}`, reason: "configTooLarge" });
        // 没开分工作树配置时 --worktree 读不了：--local 已经读全了
        if (scope === "--worktree") continue;
        throw new ApiError(ERRORS.gitFailed, { detail: "cannot read config" });
      }
      for (const record of out.toString().split("\0")) {
        const at = record.indexOf("\n");
        if (record)
          entries.push(
            at < 0 ? [record, ""] : [record.slice(0, at), record.slice(at + 1)],
          );
      }
    }
    const key = riskyConfig(entries, touchesFiles);
    if (key) throw new ApiError(ERRORS.gitUnsafeConfig, { key });
  }

  private async currentBranch(r: RepoInfo): Promise<string | undefined> {
    const ref = await this.oid(r, undefined, ["symbolic-ref", "-q", "HEAD"]);
    return ref?.startsWith("refs/heads/")
      ? ref.slice("refs/heads/".length)
      : undefined;
  }

  /** 这个分支是不是被别的工作树签出着 */
  private async checkedOut(r: RepoInfo, branch: string): Promise<boolean> {
    const list = (
      await this.run(r, ["worktree", "list", "--porcelain"], "query")
    ).toString();
    return list.split("\n").includes(`branch refs/heads/${branch}`);
  }

  private async ancestor(r: RepoInfo, a: string, b: string): Promise<boolean> {
    try {
      await this.run(r, ["merge-base", "--is-ancestor", a, b], "query");
      return true;
    } catch {
      return false;
    }
  }

  /** 一条只出一行的查询：引用解析成提交号，或给了 args 就跑它；没有、失败都回 undefined */
  private async oid(
    r: RepoInfo,
    ref?: string,
    args?: string[],
  ): Promise<string | undefined> {
    try {
      const out = await this.run(
        r,
        args ?? [
          "rev-parse",
          "--verify",
          "-q",
          "--end-of-options",
          ref ?? "HEAD",
        ],
        "query",
      );
      return out.toString().trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 输出被截断（超过 8 MiB）时：给了 cut（记录分隔符）就切掉最后那条半截的记录，前面的照用——推送预览的提交、
   * 文件列表本来就只显示前一段；没给就当出错，半截的输出不拿去判断（配置、引用、提交号）。
   */
  private async run(
    r: RepoInfo,
    args: string[],
    kind: "query" | "diff" | "write" = "write",
    cut?: number,
  ): Promise<Buffer> {
    const out = await runGit(kind, args, { ...this.options, cwd: r.root });
    if (!out.truncated) return out.stdout;
    if (cut === undefined) throw new ApiError(ERRORS.tooLarge);
    return wholeRecords(out, cut);
  }

  private queued<T>(r: RepoInfo, job: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(r.commonDir) ?? Promise.resolve()).then(
      job,
      job,
    );
    const tail = next.catch(() => {});
    this.queues.set(r.commonDir, tail);
    void tail.then(() => {
      if (this.queues.get(r.commonDir) === tail)
        this.queues.delete(r.commonDir);
    });
    return next;
  }
}
