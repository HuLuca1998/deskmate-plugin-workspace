export const WORKSPACE_CHANGED = "workspace.changed";
export function createWorkspace(ctx) {
    async function call(method, params = {}) {
        let result = await ctx.call(method, params);
        while (result && typeof result === "object" && "gitPending" in result) {
            result = await ctx.call("git.poll", { id: result.gitPending });
        }
        if (result && typeof result === "object" && "workspaceError" in result) {
            const { code, message, params: details } = result.workspaceError;
            throw Object.assign(new Error(message), { code, params: details });
        }
        return result;
    }
    return {
        workspace: {
            projects: () => call("workspace.projects"),
            list: (project, dir, opts) => call("workspace.list", { project, dir, ...opts }),
            stat: (project, paths) => call("workspace.stat", { project, paths }),
            read: (project, path, opts) => call("workspace.read", { project, path, ...opts }),
            openDefault: (project, path) => call("workspace.openDefault", { project, path }),
            reveal: (project, path) => call("workspace.reveal", { project, path }),
            async contentUrl(project, path) {
                const { mime, base64 } = await call("workspace.content", { project, path });
                const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
                return URL.createObjectURL(new Blob([bytes], { type: mime }));
            },
            watch(project, fn) {
                // sandbox 来源可能不是 secure context，不能依赖 crypto.randomUUID。
                const subscription = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");
                const params = { project, subscription };
                let active = true;
                const off = ctx.onMessage(WORKSPACE_CHANGED, (data) => {
                    const notice = data;
                    if (active && notice?.project === project)
                        fn(notice);
                });
                const registered = call("workspace.watch", params);
                void registered.then(() => {
                    if (active)
                        fn({
                            project, epoch: 0, seq: 0, invalidatedDirs: [], invalidatedFiles: [],
                            dirsOnly: false, git: { worktree: false, shared: false }, resyncRequired: true,
                        });
                }).catch(() => { });
                return () => {
                    if (!active)
                        return;
                    active = false;
                    off();
                    void registered.then(() => call("workspace.unwatch", params)).catch(() => { });
                };
            },
        },
        git: {
            repo: (project) => call("git.repo", { project }),
            status: (project) => call("git.status", { project }),
            log: (project, opts) => call("git.log", { project, ...opts }),
            commit: (project, opts) => call("git.commit", { project, ...opts }),
            commitFiles: (project, opts) => call("git.commitFiles", { project, ...opts }),
            refs: (project) => call("git.refs", { project }),
            worktrees: (project) => call("git.worktrees", { project }),
            stashes: (project) => call("git.stashes", { project }),
            numstat: (project, opts) => call("git.numstat", { project, ...opts }),
            diff: (project, path, opts) => call("git.diff", { project, path, ...opts }),
            update: (project, opts) => call("git.update", { project, ...opts }),
            pushPreview: (project, branch) => call("git.pushPreview", { project, branch }),
            pushCancel: (requestId) => call("git.pushCancel", { requestId }),
            push: (project, opts) => call("git.push", { project, ...opts }),
        },
    };
}
