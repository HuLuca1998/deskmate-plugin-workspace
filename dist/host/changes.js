import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { ApiError, ERRORS } from "./errors.js";
import { relativePath } from "./paths.js";
/**
 * 「项目有没有变」的便宜检查。插件接口 3.0 没有常驻进程，也就没有常驻的 fs.watch：
 * 页面看得见时每 1.5 秒调一次 workspace.changes，这里只 stat 少数几样——
 * git 元数据（HEAD、index、引用目录）、页面报的目录（有没有增删改名）和文件（内容改没改）。
 * 工作区里原地改了哪个文件只有 git status 知道，它贵：按上次花了多久定隔多久再跑（小仓库每次都跑，大仓库最长一分钟一次）。
 * 上次看到的样子放在 token 里交给页面带回来，命令本身不留状态；进程里留的只是缓存（几个视图一起查时共用一次 status）。
 */
/** 一次最多盯多少个目录 + 文件 */
export const MAX_INTEREST = 1000;
/** 引用目录最多走多少个（分支很多、按 / 分层很深的仓库） */
const MAX_REF_DIRS = 2000;
/** status 里改动的文件最多 stat 多少个（已经改过的文件再改一次，status 本身看不出来） */
const MAX_STATUS_FILES = 300;
/** status 花了多少，就隔它的多少倍再跑：20 毫秒的每次都跑，1 秒的隔 30 秒 */
export const STATUS_FACTOR = 30;
export const STATUS_MAX_GAP_MS = 60_000;
/** 项目是不是仓库、.git 在哪：缓存这么久，免得每次都起一个 git rev-parse */
const REPO_TTL_MS = 30_000;
export const statusGap = (ms) => Math.min(STATUS_MAX_GAP_MS, ms * STATUS_FACTOR);
const hash = (parts) => createHash("sha1").update(parts.join("\n")).digest("base64url").slice(0, 16);
/** 一个路径的签名：修改时间、大小、inode（git 换文件是先写锁文件再改名，inode 会变）；不在是 "-" */
async function sig(file) {
    try {
        const s = await lstat(file);
        return `${s.mtimeMs}:${s.size}:${s.ino}`;
    }
    catch {
        return "-";
    }
}
/** 引用目录：改一个松散引用是写锁文件再改名进来，所在目录的修改时间跟着变，所以只看目录不看文件 */
async function refDirs(root) {
    const out = [];
    const queue = [root];
    while (queue.length && out.length < MAX_REF_DIRS) {
        const dir = queue.shift();
        out.push(`${path.relative(root, dir)}=${await sig(dir)}`);
        try {
            for (const e of await readdir(dir, { withFileTypes: true }))
                if (e.isDirectory())
                    queue.push(path.join(dir, e.name));
        }
        catch {
            // 没有 refs（reftable 仓库）、读不了：签名里已经是 "-"
        }
    }
    return out;
}
/** git 元数据的两份签名：本工作树的、共用的 */
export async function metaSigs(r) {
    const wtFiles = ["HEAD", "index", "logs/HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"].map((f) => path.join(r.gitDir, f));
    const sharedFiles = [
        path.join(r.commonDir, "packed-refs"),
        path.join(r.commonDir, "worktrees"),
        path.join(r.commonDir, "reftable", "tables.list"),
        path.join(r.gitDir, "FETCH_HEAD"),
    ];
    const [wt, shared, refs] = await Promise.all([
        Promise.all(wtFiles.map(sig)),
        Promise.all(sharedFiles.map(sig)),
        refDirs(path.join(r.commonDir, "refs")),
    ]);
    return { wt: hash(wt), shared: hash([...shared, ...refs]), headMissing: wt[0] === "-" };
}
function readToken(raw, project) {
    if (!raw || typeof raw !== "object")
        return undefined;
    const t = raw;
    if (t.v !== 1 || t.project !== project || typeof t.wt !== "string" || typeof t.shared !== "string")
        return undefined;
    const paths = t.paths;
    if (!paths || typeof paths !== "object" || Array.isArray(paths))
        return undefined;
    const entries = Object.entries(paths);
    if (entries.length > MAX_INTEREST * 2 || !entries.every(([, v]) => typeof v === "string"))
        return undefined;
    const s = t.status;
    const status = s && typeof s.digest === "string" && Number.isFinite(s.at) && Number.isFinite(s.ms)
        ? { digest: s.digest, at: s.at, ms: s.ms }
        : undefined;
    return { v: 1, project, wt: t.wt, shared: t.shared, ...(status ? { status } : {}), paths: Object.fromEntries(entries) };
}
function interest(value, field) {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value) || value.length > MAX_INTEREST)
        throw new ApiError(ERRORS.invalid, { field });
    return value.map((v) => {
        if (typeof v !== "string")
            throw new ApiError(ERRORS.invalid, { field });
        // 只认项目里的相对路径；不跟符号链接（lstat），盯不到项目外面去
        relativePath(v);
        return v;
    });
}
export class ChangeChecker {
    o;
    repos = new Map();
    /** 每个项目最近一次 status：几个视图一起查时共用；带着当时的元数据签名，元数据变了就不算数 */
    statuses = new Map();
    running = new Map();
    constructor(o) {
        this.o = o;
    }
    now() {
        return this.o.now?.() ?? Date.now();
    }
    async repo(root) {
        const hit = this.repos.get(root);
        if (hit && this.now() - hit.at < REPO_TTL_MS)
            return hit.repo;
        let repo = null;
        try {
            repo = await this.o.git.repo(root);
        }
        catch {
            // 不是仓库、没装 git、查超时：只是没有 git 那一半，目录和文件照样看
        }
        this.repos.set(root, { at: this.now(), repo });
        return repo;
    }
    runStatus(r, meta, signal) {
        const going = this.running.get(r.root);
        if (going)
            return going;
        const job = (async () => {
            const start = performance.now();
            try {
                const status = await (signal ? this.o.git.withSignal(signal) : this.o.git).status(r);
                const changed = status.files.filter((f) => f.kind !== "ignored").slice(0, MAX_STATUS_FILES);
                const sigs = await Promise.all(changed.map((f) => sig(path.join(r.root, f.path))));
                const mark = { digest: hash([JSON.stringify(status), ...sigs]), at: this.now(), ms: Math.round(performance.now() - start) };
                this.statuses.set(r.root, { ...mark, ...meta });
                return mark;
            }
            catch {
                // 查不了（index 锁着、超时）：这次不比，下次再说
                return undefined;
            }
        })().finally(() => this.running.delete(r.root));
        this.running.set(r.root, job);
        return job;
    }
    /** root 是项目的真实路径；raw 是页面带来的 { token, dirs, files } */
    async check(project, root, raw, signal) {
        const dirs = interest(raw.dirs, "dirs");
        const files = interest(raw.files, "files");
        if (dirs.length + files.length > MAX_INTEREST)
            throw new ApiError(ERRORS.invalid, { field: "dirs" });
        const prev = readToken(raw.token, project);
        const repo = await this.repo(root);
        const meta = repo ? await metaSigs(repo) : { wt: "", shared: "", headMissing: false };
        // .git 没了、换了：下次重新认仓库
        if (repo && meta.headMissing)
            this.repos.delete(root);
        const keys = [...dirs.map((d) => `d:${d}`), ...files.map((f) => `f:${f}`)];
        const sigs = await Promise.all(keys.map((k) => sig(path.join(root, relativePath(k.slice(2))))));
        const paths = Object.fromEntries(keys.map((k, i) => [k, sigs[i]]));
        // 盯着的目录、文件变了：git status 多半也变了，不等它的间隔
        const touched = Boolean(prev && keys.some((k) => prev.paths[k] !== undefined && prev.paths[k] !== paths[k]));
        let status;
        if (repo) {
            const now = this.now();
            const memo = this.statuses.get(root);
            const before = prev?.status;
            const metaSame = (m) => m.wt === meta.wt && m.shared === meta.shared;
            if (memo && metaSame(memo) && now - memo.at < statusGap(memo.ms) && (!before || memo.at > before.at || (!touched && memo.at === before.at)))
                status = memo;
            else if (!before || !prev || !metaSame(prev) || touched || now - before.at >= statusGap(before.ms))
                status = (await this.runStatus(repo, meta, signal)) ?? before;
            else
                status = before;
        }
        const token = { v: 1, project, wt: meta.wt, shared: meta.shared, ...(status ? { status: { digest: status.digest, at: status.at, ms: status.ms } } : {}), paths };
        if (!prev)
            return { token, changed: null, ...(raw.token ? { resync: true } : {}) };
        const invalidatedDirs = [];
        const invalidatedFiles = [];
        for (const k of keys) {
            const was = prev.paths[k];
            if (was === undefined || was === paths[k])
                continue;
            (k.startsWith("d:") ? invalidatedDirs : invalidatedFiles).push(k.slice(2));
        }
        const worktree = prev.wt !== meta.wt || Boolean(prev.status && status && prev.status.digest !== status.digest);
        const shared = prev.shared !== meta.shared;
        if (!worktree && !shared && !invalidatedDirs.length && !invalidatedFiles.length)
            return { token, changed: null };
        return { token, changed: { invalidatedDirs, invalidatedFiles, git: { worktree, shared } } };
    }
}
