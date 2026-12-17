import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PUSH_TIMEOUT_MS } from "../sdk/deskmate.ts";
import { type PushPlan, pushUrlDigest } from "./git-write.ts";

/**
 * 推送两步确认的计划（adr-025）。插件接口 3.0 没有常驻进程：预览和确认可能落在两个进程里，
 * 所以计划写在插件的缓存目录（ctx.cacheDir）里，一个计划一个文件，按编号取；过 10 分钟作废。
 * 推送地址可能带着令牌，不落盘：只存它的摘要，确认时拿现读的地址比。
 */

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Stored {
  project: string;
  repo: string;
  expires: number;
  plan: PushPlan;
}

export class PushPlans {
  private readonly dir: string;
  private readonly now: () => number;

  constructor(cacheDir: string, now: () => number = Date.now) {
    this.dir = path.join(cacheDir, "push-plans");
    this.now = now;
  }

  private file(requestId: string): string | undefined {
    return ID.test(requestId) ? path.join(this.dir, `${requestId}.json`) : undefined;
  }

  async preview(project: { id: string; name: string }, repo: string, plan: PushPlan) {
    if (plan.aheadTotal === 0 && plan.behind === 0 && plan.remoteOid) return { status: "upToDate" as const };
    await this.prune();
    const requestId = randomUUID();
    const stored: Stored = {
      project: project.id,
      repo,
      expires: this.now() + PUSH_TIMEOUT_MS,
      plan: { ...plan, pushUrl: pushUrlDigest(plan.pushUrl) },
    };
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(requestId) as string, JSON.stringify(stored), { mode: 0o600 });
    const { branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal } = plan;
    return {
      status: "preview" as const,
      preview: {
        requestId,
        project: { id: project.id, name: project.name },
        branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal,
        ahead: plan.ahead.map(({ oid, author, time, subject }) => ({ oid, author, time, subject })),
      },
    };
  }

  /** 取出并作废：编号、项目、仓库、分支都对得上、没过期才给 */
  async take(requestId: string, project: string, repo: string, branch: string): Promise<PushPlan | undefined> {
    const file = this.file(requestId);
    if (!file) return undefined;
    let stored: Stored;
    try {
      stored = JSON.parse(await readFile(file, "utf8")) as Stored;
    } catch {
      return undefined;
    }
    await rm(file, { force: true });
    if (
      !stored || typeof stored !== "object" || stored.project !== project || stored.repo !== repo ||
      !(stored.expires > this.now()) || !stored.plan || stored.plan.branch !== branch
    )
      return undefined;
    return stored.plan;
  }

  async cancel(requestId: string): Promise<void> {
    const file = this.file(requestId);
    if (file) await rm(file, { force: true });
  }

  /** 顺手清掉过期没确认的 */
  private async prune(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    const cutoff = this.now() - PUSH_TIMEOUT_MS;
    await Promise.all(
      names.map(async (name) => {
        const file = path.join(this.dir, name);
        try {
          if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true });
        } catch {
          // 别的调用刚删掉
        }
      }),
    );
  }
}
