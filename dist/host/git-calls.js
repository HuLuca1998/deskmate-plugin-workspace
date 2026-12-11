import { randomUUID } from "node:crypto";
/** 页面 HTTP 转发 15 秒超时，联网 Git 操作可能更长。短调用直接返回，长调用保留一次执行的结果供页面继续取。 */
export class GitCalls {
    pending = new Map();
    expirations = new Map();
    waitMs;
    constructor(waitMs = 5000) {
        this.waitMs = waitMs;
    }
    async run(run) {
        const job = Promise.resolve().then(run);
        const waiting = Symbol();
        const result = await this.wait(job, waiting);
        if (result !== waiting)
            return result;
        const id = randomUUID();
        this.pending.set(id, job);
        const expire = () => {
            // 页面断开时仍保留已启动的写操作，完成后只保留一段时间供页面取结果。
            if (!this.pending.has(id))
                return;
            this.expirations.set(id, setTimeout(() => this.forget(id), 60_000).unref());
        };
        void job.then(expire, expire);
        return { gitPending: id };
    }
    async poll(id) {
        const job = this.pending.get(id);
        if (!job)
            return undefined;
        const waiting = Symbol();
        try {
            const result = await this.wait(job, waiting);
            if (result === waiting)
                return { gitPending: id };
            this.forget(id);
            return result;
        }
        catch (error) {
            this.forget(id);
            throw error;
        }
    }
    async wait(job, waiting) {
        let timer;
        try {
            return await Promise.race([
                job,
                new Promise((resolve) => { timer = setTimeout(resolve, this.waitMs, waiting); }),
            ]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    forget(id) {
        clearTimeout(this.expirations.get(id));
        this.expirations.delete(id);
        this.pending.delete(id);
    }
    dispose() {
        for (const id of this.pending.keys())
            this.forget(id);
    }
}
