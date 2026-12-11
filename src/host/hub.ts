import type { GitReader } from "./git.ts";
import { realRoot } from "./paths.ts";
import {
  type Notice,
  ProjectWatch,
  type WatchFactory,
} from "./watch.ts";

interface Subscription {
  owner: string;
  fn: (n: Notice) => void;
  off?: () => void;
}
interface Shared {
  subscriptions: Set<Subscription>;
  watch?: ProjectWatch;
}
/** 每个项目一份监听，异步查仓库期间退订也不会留下流。 */
export class WorkspaceHub {
  private projects = new Map<string, Shared>();
  private options: {
    git: GitReader;
    root(project: string): string;
    watch?: WatchFactory;
    onError?: (error: unknown) => void;
  };
  constructor(options: WorkspaceHub["options"]) {
    this.options = options;
  }
  subscribe(
    project: string,
    owner: string,
    fn: (n: Notice) => void,
  ): () => void {
    let shared = this.projects.get(project);
    const first = !shared;
    if (!shared) {
      shared = { subscriptions: new Set() };
      this.projects.set(project, shared);
    }
    const entry: Subscription = { owner, fn };
    shared.subscriptions.add(entry);
    if (shared.watch) entry.off = shared.watch.subscribe(fn);
    if (first)
      void this.start(project, shared).catch((error) => {
        this.options.onError?.(error);
        if (this.projects.get(project) === shared) {
          this.projects.delete(project);
          shared.watch?.dispose();
          for (const s of shared.subscriptions)
            s.fn({
              epoch: 0,
              seq: 0,
              invalidatedDirs: [],
              invalidatedFiles: [],
              dirsOnly: false,
              git: { worktree: false, shared: false },
              resyncRequired: true,
            });
          shared.subscriptions.clear();
        }
      });
    return () => this.remove(project, shared, entry);
  }
  private async start(project: string, shared: Shared) {
    const root = await realRoot(this.options.root(project));
    let repo: { gitDir?: string; commonDir?: string } = {};
    try {
      repo = await this.options.git.repo(root);
    } catch {
      // 不是仓库、没装 git、查超时：都只是没有 git 元数据，文件照样监听
    }
    if (this.projects.get(project) !== shared || !shared.subscriptions.size)
      return;
    shared.watch = new ProjectWatch({
      root,
      ...repo,
      watch: this.options.watch,
    });
    for (const s of shared.subscriptions) s.off = shared.watch.subscribe(s.fn);
  }
  private remove(project: string, shared: Shared, entry: Subscription) {
    if (!shared.subscriptions.delete(entry)) return;
    if (!shared.subscriptions.size) {
      shared.watch?.dispose();
      if (this.projects.get(project) === shared) this.projects.delete(project);
    } else entry.off?.();
  }
  dropOwner(owner: string, project?: string): void {
    for (const [id, shared] of this.projects)
      if (project === undefined || project === id)
        for (const s of shared.subscriptions)
          if (s.owner === owner) this.remove(id, shared, s);
  }
  dispose(): void {
    for (const s of this.projects.values()) s.watch?.dispose();
    this.projects.clear();
  }
}
