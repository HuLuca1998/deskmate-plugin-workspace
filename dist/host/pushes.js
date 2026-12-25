import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PUSH_TIMEOUT_MS } from "../sdk/deskmate.js";
import { pushUrlDigest } from "./git-write.js";
/**
 * 推送两步确认的计划（adr-025）。插件接口 3.0 没有常驻进程：预览和确认可能落在两个进程里，
 * 所以计划写在插件的缓存目录（ctx.cacheDir）里，一个计划一个文件，按编号取；过 10 分钟作废。
 * 推送地址可能带着令牌，不落盘：只存它的摘要，确认时拿现读的地址比。
 */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * 存盘读回来的计划当 unknown 逐项看（缓存目录里的文件可能是旧版本写的、被截断的）：推送要用的每一项类型都对才算数。
 * 预览用的提交、文件列表确认时用不着，不带回去。
 */
function readStored(raw) {
    if (!raw || typeof raw !== "object")
        return undefined;
    const s = raw;
    const p = s.plan;
    if (typeof s.project !== "string" || typeof s.repo !== "string" || typeof s.expires !== "number" || !p || typeof p !== "object")
        return undefined;
    const { branch, remote, remoteBranch, pushUrl, tracked, localOid, remoteOid, aheadTotal, behind, filesTotal } = p;
    const count = (n) => typeof n === "number" && Number.isFinite(n);
    if (typeof branch !== "string" || typeof remote !== "string" || typeof remoteBranch !== "string" ||
        typeof pushUrl !== "string" || typeof tracked !== "boolean" || typeof localOid !== "string" ||
        !(remoteOid === null || typeof remoteOid === "string") || !count(aheadTotal) || !count(behind) || !count(filesTotal))
        return undefined;
    return {
        project: s.project,
        repo: s.repo,
        expires: s.expires,
        plan: { branch, remote, remoteBranch, pushUrl, tracked, localOid, remoteOid, ahead: [], aheadTotal, behind, files: [], filesTotal },
    };
}
export class PushPlans {
    dir;
    now;
    constructor(cacheDir, now = Date.now) {
        this.dir = path.join(cacheDir, "push-plans");
        this.now = now;
    }
    file(requestId) {
        return ID.test(requestId) ? path.join(this.dir, `${requestId}.json`) : undefined;
    }
    async preview(project, repo, plan) {
        if (plan.aheadTotal === 0 && plan.behind === 0 && plan.remoteOid)
            return { status: "upToDate" };
        await this.prune();
        const requestId = randomUUID();
        const stored = {
            project: project.id,
            repo,
            expires: this.now() + PUSH_TIMEOUT_MS,
            plan: { ...plan, pushUrl: pushUrlDigest(plan.pushUrl) },
        };
        await mkdir(this.dir, { recursive: true });
        await writeFile(this.file(requestId), JSON.stringify(stored), { mode: 0o600 });
        const { branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal } = plan;
        return {
            status: "preview",
            preview: {
                requestId,
                project: { id: project.id, name: project.name },
                branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal,
                ahead: plan.ahead.map(({ oid, author, time, subject }) => ({ oid, author, time, subject })),
            },
        };
    }
    /**
     * 取出并作废：编号、项目、仓库、分支都对得上、没过期才给。
     * 先把文件改名再读——改名是原子的，同时来的两次确认（连点、两个窗口）只有一个抢得到；
     * 以前先读后删，两次都读得到，同一个计划会被推两遍。
     */
    async take(requestId, project, repo, branch) {
        const file = this.file(requestId);
        if (!file)
            return undefined;
        const mine = `${file}.${randomUUID()}.taken`;
        try {
            await rename(file, mine);
        }
        catch {
            // 没有这个计划，或者别的确认刚拿走
            return undefined;
        }
        let raw;
        try {
            raw = JSON.parse(await readFile(mine, "utf8"));
        }
        catch {
            raw = undefined;
        }
        finally {
            await rm(mine, { force: true });
        }
        const stored = readStored(raw);
        if (!stored || stored.project !== project || stored.repo !== repo || !(stored.expires > this.now()) || stored.plan.branch !== branch)
            return undefined;
        return stored.plan;
    }
    async cancel(requestId) {
        const file = this.file(requestId);
        if (file)
            await rm(file, { force: true });
    }
    /** 顺手清掉过期没确认的 */
    async prune() {
        let names;
        try {
            names = await readdir(this.dir);
        }
        catch {
            return;
        }
        const cutoff = this.now() - PUSH_TIMEOUT_MS;
        await Promise.all(names.map(async (name) => {
            const file = path.join(this.dir, name);
            try {
                if ((await stat(file)).mtimeMs < cutoff)
                    await rm(file, { force: true });
            }
            catch {
                // 别的调用刚删掉
            }
        }));
    }
}
