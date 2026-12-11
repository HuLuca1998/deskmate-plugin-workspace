import { randomUUID } from "node:crypto";
import { PUSH_TIMEOUT_MS } from "../sdk/deskmate.js";
export class PushRequests {
    pending = new Map();
    preview(project, repo, plan) {
        if (plan.aheadTotal === 0 && plan.behind === 0 && plan.remoteOid)
            return { status: "upToDate" };
        const requestId = randomUUID();
        const timer = setTimeout(() => this.cancel(requestId), PUSH_TIMEOUT_MS);
        timer.unref();
        this.pending.set(requestId, { repo, project: project.id, plan, timer });
        const { branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal } = plan;
        return {
            status: "preview",
            preview: {
                requestId, project: { id: project.id, name: project.name },
                branch, remote, remoteBranch, remoteOid, aheadTotal, behind, files, filesTotal,
                ahead: plan.ahead.map(({ oid, author, time, subject }) => ({ oid, author, time, subject })),
            },
        };
    }
    take(requestId, project, repo, branch) {
        const pending = this.pending.get(requestId);
        if (!pending || pending.project !== project || pending.repo !== repo || pending.plan.branch !== branch)
            return;
        this.cancel(requestId);
        return pending.plan;
    }
    cancel(requestId) {
        const pending = this.pending.get(requestId);
        if (pending)
            clearTimeout(pending.timer);
        this.pending.delete(requestId);
    }
    dispose() {
        for (const id of this.pending.keys())
            this.cancel(id);
    }
}
