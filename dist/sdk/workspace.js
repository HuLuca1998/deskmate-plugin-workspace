/** 看得见时多久查一次项目变没变 */
export const WATCH_INTERVAL_MS = 1500;
/** 查出错（项目删了、宿主忙）时退到多久一次 */
const WATCH_RETRY_MS = 5000;
export function createWorkspace(ctx) {
    async function call(method, params = {}) {
        // 插件接口 3.0：长的 git 命令（推送、更新）在清单里放宽了超时，call 一直等到它做完
        const result = await ctx.call(method, params);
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
            find: (project, query, opts) => call("workspace.find", { project, query, ...opts }),
            openDefault: (project, path) => call("workspace.openDefault", { project, path }),
            reveal: (project, path) => call("workspace.reveal", { project, path }),
            async contentUrl(project, path) {
                const { mime, base64 } = await call("workspace.content", { project, path });
                // 4 MiB 的图片是几百万个字节：直接循环，不为每个字节调一次回调
                const binary = atob(base64);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++)
                    bytes[i] = binary.charCodeAt(i);
                return URL.createObjectURL(new Blob([bytes], { type: mime }));
            },
            watch(project, fn, opts) {
                // 插件没有常驻进程，也就没有常驻的文件监听：看得见时定时问一次「变没变」（便宜，见 host/changes.ts）。
                // 停（看不见、换项目、关页面）由调用方退订；上次看到的样子（token）在这里带着
                const every = opts?.intervalMs ?? WATCH_INTERVAL_MS;
                let active = true;
                let token = null;
                let first = true;
                let seq = 0;
                let timer;
                const resync = (epoch) => ({
                    project, epoch, seq: epoch === 0 ? 0 : ++seq, invalidatedDirs: [], invalidatedFiles: [],
                    dirsOnly: false, git: { worktree: false, shared: false }, resyncRequired: true,
                });
                const tick = async () => {
                    let delay = every;
                    try {
                        const interest = opts?.interest?.() ?? {};
                        const result = await call("workspace.changes", {
                            project, token, ...(interest.dirs?.length ? { dirs: interest.dirs.slice(0, 900) } : {}), ...(interest.files?.length ? { files: interest.files.slice(0, 100) } : {}),
                        });
                        if (!active)
                            return;
                        const before = { token, first };
                        token = result.token;
                        try {
                            // 第一次：补上没在看的这段时间（和原来登记监听后的那一次一样）
                            if (first) {
                                first = false;
                                fn(resync(0));
                            }
                            else if (result.resync)
                                fn(resync(1));
                            else if (result.changed)
                                fn({ project, epoch: 1, seq: ++seq, dirsOnly: false, resyncRequired: false, ...result.changed });
                        }
                        catch (error) {
                            // 页面的回调抛错：这次变化没处理成。token 退回去，下一次还会报同一个变化，不然它就丢了。
                            // 这不是查询出错，不用退到慢的重试间隔
                            ({ token, first } = before);
                            console.warn("[workspace] 处理文件变化时出错", error);
                        }
                    }
                    catch {
                        delay = WATCH_RETRY_MS;
                    }
                    if (active)
                        timer = setTimeout(() => void tick(), delay);
                };
                void tick();
                return () => {
                    active = false;
                    clearTimeout(timer);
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
