import { watch as fsWatch } from "node:fs";
import path from "node:path";
function inside(parent, target) {
    return (target === parent ||
        target.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep));
}
/** 首个订阅才打开监听，最后一个离开立即释放所有流。 */
/** 默认不看的目录：依赖和产物，一次安装、一次构建就是上万个事件 */
const DEFAULT_IGNORE = new Set([
    "node_modules",
    "dist",
    "build",
    "target",
    ".cache",
    ".next",
    ".venv",
]);
/** 路径里有没有一段是忽略的目录名：顺着分隔符扫，不切数组 */
function ignored(name, names) {
    let from = 0;
    for (;;) {
        const to = name.indexOf(path.sep, from);
        if (names.has(name.slice(from, to === -1 ? undefined : to)))
            return true;
        if (to === -1)
            return false;
        from = to + 1;
    }
}
export class ProjectWatch {
    o;
    subscribers = new Set();
    streams = [];
    timer;
    epoch = 0;
    seq = 0;
    disposed = false;
    restarting = false;
    restartTimes = [];
    restartTimer;
    pending = this.empty();
    ignore;
    constructor(o) {
        this.ignore = o.ignore ? new Set(o.ignore) : DEFAULT_IGNORE;
        this.o = o;
    }
    empty() {
        return {
            dirs: new Set(),
            files: new Set(),
            dirsOnly: false,
            worktree: false,
            shared: false,
            resync: false,
        };
    }
    /** 订阅返回独立的退订函数。 */
    subscribe(fn) {
        if (this.disposed)
            return () => { };
        const listener = (n) => fn(n);
        this.subscribers.add(listener);
        if (this.subscribers.size === 1)
            this.start();
        return () => {
            if (!this.subscribers.delete(listener))
                return;
            if (this.subscribers.size === 0) {
                this.stop();
                this.restartTimes = [];
                this.epoch++;
            }
        };
    }
    start() {
        const roots = [this.o.root];
        if (this.o.commonDir && !inside(this.o.root, this.o.commonDir))
            roots.push(this.o.commonDir);
        if (this.o.gitDir &&
            !roots.some((root) => inside(root, this.o.gitDir ?? "")))
            roots.push(this.o.gitDir);
        try {
            for (const root of roots) {
                const stream = (this.o.watch ?? fsWatch)(root, {
                    recursive: true,
                });
                this.streams.push(stream);
                stream.on("change", (_event, filename) => {
                    if (this.streams.includes(stream))
                        this.event(root, filename);
                });
                stream.on("error", () => {
                    if (this.streams.includes(stream))
                        this.restart();
                });
            }
        }
        catch {
            // 建流失败同样暴露缺口；不能同步无限重试不可监听的路径。
            this.stop();
            this.epoch++;
            this.pending.resync = true;
            this.flush();
        }
    }
    stop() {
        clearTimeout(this.restartTimer);
        this.restartTimer = undefined;
        const streams = this.streams;
        this.streams = [];
        for (const stream of streams)
            stream.close();
        clearTimeout(this.timer);
        this.timer = undefined;
        this.pending = this.empty();
    }
    restart() {
        if (this.restarting || this.disposed || !this.subscribers.size)
            return;
        this.restarting = true;
        this.stop();
        this.epoch++;
        const now = Date.now();
        this.restartTimes = this.restartTimes.filter((time) => now - time < 10000);
        this.restartTimes.push(now);
        if (this.restartTimes.length >= 3) {
            // 连续坏流不能占满事件循环；保留订阅，在冷却后重新尝试。
            this.restartTimer = setTimeout(() => {
                this.restartTimer = undefined;
                if (!this.disposed && this.subscribers.size)
                    this.start();
            }, 5000);
        }
        else {
            this.start();
        }
        this.pending.resync = true;
        this.flush();
        this.restarting = false;
    }
    event(root, filename) {
        if (filename === null) {
            this.pending.resync = true;
            this.pending.worktree = true;
            this.pending.shared ||= Boolean(this.o.commonDir && inside(root, this.o.commonDir));
            this.batch();
            return;
        }
        const name = filename.toString();
        // 忽略的目录出现在路径的哪一层都丢（monorepo 里是 server/node_modules），在算任何路径之前
        if (root === this.o.root && ignored(name, this.ignore))
            return;
        const absolute = path.resolve(root, name);
        const inGit = Boolean(this.o.gitDir && inside(this.o.gitDir, absolute));
        const inCommon = Boolean(this.o.commonDir && inside(this.o.commonDir, absolute));
        if (inGit || inCommon) {
            const base = inCommon ? this.o.commonDir : this.o.gitDir;
            const parts = path.relative(base ?? root, absolute).split(path.sep);
            // 按位置认：分支可以叫 fix/objects、logs、x.new，不能因为名字像就吞掉它的更新
            const top = parts[0] === "worktrees" ? parts[2] : parts[0];
            const last = parts.at(-1) ?? "";
            if (top === "objects" ||
                top === "logs" ||
                last.endsWith(".lock") ||
                last.endsWith(".new") ||
                last.startsWith("tmp_obj_"))
                return;
            if (inCommon &&
                parts[0] === "worktrees" &&
                (!inGit || this.o.gitDir === this.o.commonDir))
                return;
            const shared = inCommon && (parts[0] === "refs" || parts[0] === "packed-refs");
            if (shared)
                this.pending.shared = true;
            else if (inGit)
                this.pending.worktree = true;
            else
                return;
        }
        else {
            if (!inside(this.o.root, absolute))
                return;
            const rel = path
                .relative(this.o.root, absolute)
                .split(path.sep)
                .join("/");
            this.pending.dirs.add(path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel));
            if (!this.pending.dirsOnly) {
                this.pending.files.add(rel);
                if (this.pending.files.size > 200) {
                    this.pending.files.clear();
                    this.pending.dirsOnly = true;
                }
            }
            this.pending.worktree = true;
        }
        this.batch();
    }
    batch() {
        this.timer ??= setTimeout(() => {
            this.timer = undefined;
            this.flush();
        }, this.o.batchMs ?? 100);
    }
    flush() {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.subscribers.size || this.disposed)
            return;
        const p = this.pending;
        this.pending = this.empty();
        const notice = {
            epoch: this.epoch,
            seq: ++this.seq,
            invalidatedDirs: [...p.dirs],
            invalidatedFiles: [...p.files],
            dirsOnly: p.dirsOnly,
            git: { worktree: p.worktree, shared: p.shared },
            resyncRequired: p.resync,
        };
        for (const fn of this.subscribers)
            fn(notice);
    }
    /** 永久释放监听和订阅。 */
    dispose() {
        this.disposed = true;
        this.stop();
        this.subscribers.clear();
    }
}
