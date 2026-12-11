import { randomUUID } from "node:crypto";
import type { PushPlan } from "./git-write.ts";

import { PUSH_TIMEOUT_MS } from "../sdk/deskmate.ts";

export class PushRequests {
  private pending = new Map<string, { repo: string; project: string; plan: PushPlan; timer: NodeJS.Timeout }>();

  preview(project: { id: string; name: string }, repo: string, plan: PushPlan) {
    if (plan.aheadTotal === 0 && plan.behind === 0 && plan.remoteOid)
      return { status: "upToDate" as const };
    const requestId = randomUUID();
    const timer = setTimeout(() => this.cancel(requestId), PUSH_TIMEOUT_MS);
    timer.unref();
    this.pending.set(requestId, { repo, project: project.id, plan, timer });
    const { branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal } = plan;
    return {
      status: "preview" as const,
      preview: {
        requestId, project: { id: project.id, name: project.name },
        branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal,
        ahead: plan.ahead.map(({ oid, author, time, subject }) => ({ oid, author, time, subject })),
      },
    };
  }

  take(requestId: string, project: string, repo: string, branch: string): PushPlan | undefined {
    const pending = this.pending.get(requestId);
    if (!pending || pending.project !== project || pending.repo !== repo || pending.plan.branch !== branch)
      return;
    this.cancel(requestId);
    return pending.plan;
  }

  cancel(requestId: string): void {
    const pending = this.pending.get(requestId);
    if (pending) clearTimeout(pending.timer);
    this.pending.delete(requestId);
  }

  dispose(): void {
    for (const id of this.pending.keys()) this.cancel(id);
  }
}
