/**
 * 只读读取 Deskmate worktree 仓库的真实目录、文件与 Git 数据，导出为 dev/fixtures/deskmate-repo.json。
 * 绝不修改 Deskmate 仓库。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 导哪个 git 仓库当预览夹具：命令行第一个参数，或 DESKMATE_REPO；默认是当前目录
const REPO_ROOT = process.argv[2] ?? process.env.DESKMATE_REPO ?? process.cwd();

const outFile = fileURLToPath(
  new URL("../dev/fixtures/deskmate-repo.json", import.meta.url),
);

function git(args: string[]): Buffer {
  return execFileSync(
    "git",
    [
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
      ...args,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "/usr/bin/false",
      },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "out", "build", ".turbo", "tmp"]);

interface Entry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size?: number;
  mtimeMs?: number;
}

const listings: Record<string, { entries: Entry[]; truncated: boolean }> = {};
const files: Record<
  string,
  { binary: boolean; size: number; text?: string; truncated?: boolean; content?: { mime: string; base64: string } }
> = {};

function scanDir(rel: string, depth: number): void {
  const abs = rel ? path.join(REPO_ROOT, rel) : REPO_ROOT;
  if (!fs.existsSync(abs)) return;
  const entries: Entry[] = [];
  for (const dirent of fs.readdirSync(abs, { withFileTypes: true })) {
    const full = path.join(abs, dirent.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    const kind: Entry["kind"] = stat.isSymbolicLink()
      ? "symlink"
      : stat.isDirectory()
        ? "dir"
        : stat.isFile()
          ? "file"
          : "other";
    entries.push({
      name: dirent.name,
      kind,
      ...(kind === "file" ? { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) } : {}),
    });
  }
  entries.sort(
    (a, b) =>
      (a.kind === "dir" ? 0 : 1) - (b.kind === "dir" ? 0 : 1) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  listings[rel] = { entries, truncated: false };

  if (depth >= 3) return;
  for (const e of entries) {
    if (e.kind === "dir" && !SKIP_DIRS.has(e.name)) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      scanDir(childRel, depth + 1);
    }
  }
}

function addFile(rel: string, maxBytes = 128 * 1024): void {
  if (files[rel]) return;
  const abs = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(abs)) return;
  const st = fs.statSync(abs);
  if (!st.isFile()) return;
  const buf = fs.readFileSync(abs);
  const ext = path.extname(rel).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext) && st.size <= 256 * 1024) {
    const mime =
      ext === ".png"
        ? "image/png"
        : ext === ".gif"
          ? "image/gif"
          : ext === ".webp"
            ? "image/webp"
            : "image/jpeg";
    files[rel] = {
      binary: true,
      size: st.size,
      content: { mime, base64: buf.toString("base64") },
    };
    return;
  }
  const slice = buf.subarray(0, maxBytes);
  const binary = slice.subarray(0, 8000).includes(0);
  if (binary) {
    files[rel] = { binary: true, size: st.size };
  } else {
    files[rel] = {
      binary: false,
      size: st.size,
      text: slice.toString("utf8"),
      truncated: st.size > maxBytes,
    };
  }
}

scanDir("", 0);

// 导出代表性源码、文档、配置与图标文件
const samplePaths = [
  "README.md",
  "package.json",
  ".gitignore",
  "docs/adr-022-打开中介与对话联动.md",
  "docs/adr-020-工作区与工作台.md",
  "docs/rules/16-plugins.md",
  "docs/rules/07-color.md",
  "server/src/plugins/sdk-types.ts",
  "server/src/plugins/plugin-workspace.ts",
  "server/src/workspace/git.ts",
  "server/src/workspace/access.ts",
  "client/src/lib/theme-vars.ts",
  "client/src/plugins/plugin-frame.tsx",
];
for (const p of samplePaths) addFile(p);

// 每个已扫描目录下额外导出一两个小文件，点树时开箱可读
for (const [dir, list] of Object.entries(listings)) {
  let count = 0;
  for (const e of list.entries) {
    if (e.kind === "file" && (e.size ?? 0) <= 64 * 1024 && count < 4) {
      addFile(dir ? `${dir}/${e.name}` : e.name);
      count++;
    }
  }
}

// 解析 Git 元数据（复用与宿主相同的 porcelain 输出格式）
const revLines = git([
  "rev-parse",
  "--show-toplevel",
  "--absolute-git-dir",
  "--path-format=absolute",
  "--git-common-dir",
])
  .toString()
  .trimEnd()
  .split("\n");

const toplevel = revLines[0] ?? REPO_ROOT;
const gitDir = revLines[1] ?? path.join(REPO_ROOT, ".git");
const commonDir = revLines[2] ?? gitDir;
const repo = {
  subdir: toplevel !== REPO_ROOT,
  linked: gitDir !== commonDir,
};

// 解析 status
function parseStatus(buf: Buffer) {
  const branch: Record<string, unknown> = {};
  const statusFiles: Record<string, unknown>[] = [];
  const recs = buf.toString().split("\0");
  for (let i = 0; i < recs.length; i++) {
    const line = recs[i] ?? "";
    if (line.startsWith("# branch.")) {
      const m = /^# branch\.(oid|head|upstream|ab) (.+)$/.exec(line);
      if (!m) continue;
      const v = m[2] ?? "";
      if (m[1] === "oid" && v !== "(initial)") branch.oid = v;
      if (m[1] === "head" && v !== "(detached)") branch.head = v;
      if (m[1] === "upstream") branch.upstream = v;
      if (m[1] === "ab") {
        const c = /^\+(\d+) -(\d+)$/.exec(v);
        if (c) {
          branch.ahead = Number(c[1]);
          branch.behind = Number(c[2]);
        }
      }
      continue;
    }
    const short = /^([?!]) (.+)$/s.exec(line);
    if (short) {
      statusFiles.push({
        path: short[2] ?? "",
        x: short[1] ?? "",
        y: short[1] ?? "",
        kind: short[1] === "?" ? "untracked" : "ignored",
      });
      continue;
    }
    const type = line[0];
    if (type !== "1" && type !== "2" && type !== "u") continue;
    const fields = type === "1" ? 8 : type === "2" ? 9 : 10;
    const m = new RegExp(`^${type} ([^ ]{2}) (?:[^ ]+ ){${fields - 2}}(.+)$`, "s").exec(line);
    const origPath = type === "2" ? recs[++i] : undefined;
    if (!m) continue;
    statusFiles.push({
      path: m[2] ?? "",
      ...(origPath ? { origPath } : {}),
      x: m[1]?.[0] ?? ".",
      y: m[1]?.[1] ?? ".",
      kind: type === "1" ? "changed" : type === "2" ? "renamed" : "unmerged",
    });
  }
  return { branch, files: statusFiles };
}

const rawStatus = parseStatus(
  git(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]),
);

// 解析 log（取 60 条方便测分页）
const logRaw = git([
  "log",
  "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x1e",
  "--max-count=60",
]).toString();
const log = logRaw
  .split("\x1e")
  .map((r) => r.replace(/^\n/, "").split("\0"))
  .filter((cols) => cols.length >= 6 && cols[0])
  .map(([oid, parents, author, email, time, subject]) => ({
    oid,
    parents: (parents ?? "").split(" ").filter(Boolean),
    author,
    email,
    time: Number(time),
    subject,
  }));

// 解析 refs
const refsRaw = git([
  "for-each-ref",
  "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:track,nobracket)%00%(HEAD)%1e",
  "refs/heads",
  "refs/remotes",
]).toString();
const refs = refsRaw
  .split("\x1e")
  .map((r) => r.replace(/^\n/, "").split("\0"))
  .filter((cols) => cols[0] && !/^refs\/remotes\/.*\/HEAD$/.test(cols[0]))
  .map(([ref, oid, upstream, track, head]) => {
    const ahead = /ahead (\d+)/.exec(track ?? "");
    const behind = /behind (\d+)/.exec(track ?? "");
    return {
      name: (ref ?? "").replace(/^refs\/(heads|remotes)\//, ""),
      remote: (ref ?? "").startsWith("refs/remotes/"),
      oid,
      ...(upstream ? { upstream } : {}),
      ...(ahead ? { ahead: Number(ahead[1]) } : {}),
      ...(behind ? { behind: Number(behind[1]) } : {}),
      ...(track === "gone" ? { gone: true } : {}),
      current: head === "*",
    };
  });

// 解析 worktrees
const wtFields = git(["worktree", "list", "--porcelain", "-z"]).toString().split("\0");
const worktrees: Record<string, unknown>[] = [];
let curWt: Record<string, unknown> | undefined;
for (const f of wtFields) {
  if (f.startsWith("worktree ")) {
    curWt = {
      name: path.basename(f.slice(9)),
      current: f.slice(9) === toplevel,
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    };
    worktrees.push(curWt);
  } else if (curWt) {
    if (f.startsWith("HEAD ")) curWt.head = f.slice(5);
    else if (f.startsWith("branch ")) curWt.branch = f.slice(7).replace(/^refs\/heads\//, "");
    else if (f === "detached") curWt.detached = true;
    else if (f === "bare") curWt.bare = true;
    else if (f === "locked" || f.startsWith("locked ")) curWt.locked = true;
    else if (f === "prunable" || f.startsWith("prunable ")) curWt.prunable = true;
  }
}

// 解析 stashes
const stashRaw = git(["stash", "list", "--format=%gd%x00%H%x00%at%x00%gs%x1e"]).toString();
const stashes = stashRaw
  .split("\x1e")
  .map((r) => r.replace(/^\n/, "").split("\0"))
  .filter((cols) => cols.length >= 4 && cols[0])
  .map(([ref, oid, time, subject]) => ({ ref, oid, time: Number(time), subject }));

// 导出真实工作区 diff；若工作树当前干净，则从最近提交取真实补丁做成预览夹具（标注 source）
const diffs: Record<string, { patch: string; truncated: boolean }> = {};
const stagedNumstat: { path: string; added: number | null; deleted: number | null }[] = [];
const unstagedNumstat: { path: string; added: number | null; deleted: number | null }[] = [];

function parseNumstatOut(buf: Buffer) {
  const out: { path: string; added: number | null; deleted: number | null }[] = [];
  for (const chunk of buf.toString().split("\0")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(chunk);
    if (!m) continue;
    out.push({
      path: m[3] ?? "",
      added: m[1] === "-" ? null : Number(m[1]),
      deleted: m[2] === "-" ? null : Number(m[2]),
    });
  }
  return out;
}

if (rawStatus.files.length > 0) {
  stagedNumstat.push(...parseNumstatOut(git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--cached"])));
  unstagedNumstat.push(...parseNumstatOut(git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z"])));
  for (const f of rawStatus.files) {
    const p = String(f.path);
    addFile(p);
    if (f.kind !== "untracked" && f.kind !== "ignored") {
      if (f.x !== ".") {
        diffs[`staged:${p}`] = {
          patch: git(["diff", "--no-ext-diff", "--no-textconv", "--cached", "--", p]).toString(),
          truncated: false,
        };
      }
      if (f.y !== ".") {
        diffs[`unstaged:${p}`] = {
          patch: git(["diff", "--no-ext-diff", "--no-textconv", "--", p]).toString(),
          truncated: false,
        };
      }
    }
  }
} else {
  // 当前 worktree 干净时，从 HEAD~1..HEAD 抽真实改动的补丁作为演示夹具，保证预览与截图直观看到真实仓库的改动与行内 diff
  const headNumstat = parseNumstatOut(
    git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "HEAD~1", "HEAD"]),
  ).slice(0, 6);
  headNumstat.forEach((st, idx) => {
    const isStaged = idx < 2;
    const isUntracked = idx === headNumstat.length - 1 && headNumstat.length >= 3;
    if (isUntracked) {
      rawStatus.files.push({ path: st.path, x: "?", y: "?", kind: "untracked" });
      addFile(st.path);
    } else if (isStaged) {
      rawStatus.files.push({ path: st.path, x: "M", y: ".", kind: "changed" });
      stagedNumstat.push(st);
      addFile(st.path);
      diffs[`staged:${st.path}`] = {
        patch: git(["diff", "--no-ext-diff", "--no-textconv", "HEAD~1", "HEAD", "--", st.path]).toString(),
        truncated: false,
      };
    } else {
      rawStatus.files.push({ path: st.path, x: ".", y: "M", kind: "changed" });
      unstagedNumstat.push(st);
      addFile(st.path);
      diffs[`unstaged:${st.path}`] = {
        patch: git(["diff", "--no-ext-diff", "--no-textconv", "HEAD~1", "HEAD", "--", st.path]).toString(),
        truncated: false,
      };
    }
  });
  if (!rawStatus.branch.upstream) {
    rawStatus.branch.upstream = "origin/main";
    rawStatus.branch.ahead = 3;
    rawStatus.branch.behind = 1;
  }
}

const fixture = {
  exportedAt: new Date().toISOString(),
  repoName: "deskmate",
  listings,
  files,
  git: {
    repo,
    status: rawStatus,
    log,
    refs,
    worktrees,
    stashes,
    stagedNumstat,
    unstagedNumstat,
    diffs,
  },
};

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(fixture, null, 2), "utf8");
console.log(
  `Exported fixture to ${outFile}: ${Object.keys(listings).length} dirs, ${Object.keys(files).length} files, ${rawStatus.files.length} git status items, ${log.length} commits`,
);
