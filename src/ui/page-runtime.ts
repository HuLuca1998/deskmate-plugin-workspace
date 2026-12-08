/** 文件页与 Git 页共用宿主：项目切换、未授权续开、监听省电、onOpen 合批与视图状态广播。 */
import type { ViewState } from "../core/agent-tools.ts";
import { shouldStartWatch } from "../core/git-view.ts";
import { OpenQueue } from "../core/open-follow.ts";
import type { OpenEvent, OpenTarget, PluginContext, WorkspaceInvalidation } from "../sdk/deskmate.ts";
import type { IconName } from "./icons.ts";
import { buildAuthGate, buildStateView, ProjectController } from "./project-bar.ts";

export interface PageHostOptions {
  ctx: PluginContext;
  overlayEl: HTMLElement;
  emptyIcon: IconName;
  emptyDesc: string;
  loadingTitle: string;
  acceptsTarget: (target: OpenTarget) => boolean;
  canAcceptEvent?: (event: OpenEvent) => boolean;
  pendingHint?: (event: OpenEvent) => string | undefined;
  onModeChange: (mode: string) => void;
  onProjectReset?: () => void;
  loadProject: (projectId: string, keepSelection: boolean, token: number) => Promise<"ready" | "unauthorized" | "other">;
  onDefaultAfterLoad: (projectId: string, keepSelection: boolean) => Promise<void>;
  onExecuteOpen: (event: OpenEvent) => Promise<void>;
  onInvalidation: (projectId: string, notice: WorkspaceInvalidation) => void;
  readView: () => ViewState | null;
}

export class WorkspacePageHost {
  readonly ctx: PluginContext;
  readonly projCtrl: ProjectController;
  mode = "loading";
  currentProject: string | null = null;
  loadToken = 0;

  private readonly opts: PageHostOptions;
  private readonly openQueue = new OpenQueue();
  private pendingAuthOpen: OpenEvent | null = null;
  private initializing = true;
  private deferredProject: string | null | undefined = undefined;
  private unwatch: (() => void) | null = null;
  private initResyncTimer: ReturnType<typeof setTimeout> | null = null;
  private watchedProject: string | null = null;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPayload = "";
  private readonly offOpen?: () => void;
  private readonly offVis: () => void;
  private readonly onSelection = () => this.scheduleView(150);
  private readonly onPageHide = () => this.clearView();

  constructor(opts: PageHostOptions) {
    this.opts = opts;
    this.ctx = opts.ctx;
    this.projCtrl = new ProjectController(opts.ctx, (nextId) => {
      this.pendingAuthOpen = null;
      void this.switchProject(nextId);
    });
    document.addEventListener("selectionchange", this.onSelection);
    window.addEventListener("pagehide", this.onPageHide);

    this.offOpen = this.ctx.onOpen?.((event) => {
      if (!this.opts.acceptsTarget(event.target)) return;
      if (!this.initializing && this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event)) return;
      if (this.initializing || this.mode === "loading") { this.openQueue.enqueue(event); return; }
      if (this.mode === "unauthorized" && event.target.project === this.currentProject) {
        this.pendingAuthOpen = event;
        this.showUnauthorized(event.target.project);
        return;
      }
      void this.handleOpen(event);
    });

    this.offVis = this.ctx.ui.onVisibility((vis) => {
      if (!vis) { this.stopWatch(); this.clearView(); return; }
      if (this.deferredProject !== undefined) {
        const p = this.deferredProject;
        this.deferredProject = undefined;
        void this.switchProject(p);
        return;
      }
      if (!this.currentProject || this.mode !== "ready") return;
      this.startWatch(this.currentProject, false);
      this.pushViewNow();
    });
  }

  async start(extraInit?: () => Promise<void>): Promise<void> {
    const [initialProject] = await Promise.all([this.projCtrl.init(), extraInit ? extraInit() : Promise.resolve()]);
    this.initializing = false;
    const early = this.openQueue.take();
    if (early && (!this.opts.canAcceptEvent || this.opts.canAcceptEvent(early))) {
      await this.handleOpen(early);
      return;
    }
    // 后台预载的不可见页面暂不发目录/Git/文件请求，等首次可见再加载
    if (!this.ctx.ui.visible()) {
      this.deferredProject = initialProject;
      this.currentProject = initialProject;
      return;
    }
    await this.switchProject(initialProject);
  }

  setMode(next: string): void { this.mode = next; this.opts.onModeChange(next); }
  isStale(token: number, projectId: string): boolean { return token !== this.loadToken || projectId !== this.currentProject; }

  startWatch(projectId: string, skipInitialResync = false): void {
    const visible = this.ctx.ui.visible();
    if (!visible) { this.stopWatch(); return; }
    if (!shouldStartWatch(this.watchedProject, projectId, visible)) return;
    this.stopWatch();
    this.watchedProject = projectId;
    let skipFirst = skipInitialResync;
    if (skipFirst) {
      this.initResyncTimer = setTimeout(() => { skipFirst = false; this.initResyncTimer = null; }, 2000);
    }
    this.unwatch = this.ctx.workspace.watch(projectId, (n) => {
      if (skipFirst && n.resyncRequired && n.epoch === 0 && n.seq === 0) {
        skipFirst = false;
        if (this.initResyncTimer !== null) { clearTimeout(this.initResyncTimer); this.initResyncTimer = null; }
        return;
      }
      this.opts.onInvalidation(projectId, n);
    });
  }

  stopWatch(): void {
    if (this.initResyncTimer !== null) { clearTimeout(this.initResyncTimer); this.initResyncTimer = null; }
    this.unwatch?.();
    this.unwatch = null;
    this.watchedProject = null;
  }

  pushViewNow(): void {
    if (this.broadcastTimer !== null) { clearTimeout(this.broadcastTimer); this.broadcastTimer = null; }
    if (!this.ctx.ui.visible()) { this.clearView(); return; }
    const next = this.opts.readView();
    const raw = next ? JSON.stringify(next) : "null";
    if (raw === this.lastPayload) return;
    this.lastPayload = raw;
    void this.ctx.broadcast?.("view", next).catch(() => {});
  }

  scheduleView(delayMs = 150): void {
    if (this.broadcastTimer !== null) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = setTimeout(() => { this.broadcastTimer = null; this.pushViewNow(); }, delayMs);
  }

  clearView(): void {
    if (this.broadcastTimer !== null) { clearTimeout(this.broadcastTimer); this.broadcastTimer = null; }
    if (this.lastPayload === "null") return;
    this.lastPayload = "null";
    void this.ctx.broadcast?.("view", null).catch(() => {});
  }

  showUnauthorized(projectId: string): void {
    this.stopWatch();
    this.setMode("unauthorized");
    this.clearView();
    const hint = this.pendingAuthOpen?.target.project === projectId ? this.opts.pendingHint?.(this.pendingAuthOpen) : undefined;
    this.opts.overlayEl.replaceChildren(
      buildAuthGate({
        projectName: this.projCtrl.nameOf(projectId),
        ...(hint ? { pendingHint: hint } : {}),
        onRequest: async () => {
          const granted = await this.ctx.workspace.request(projectId);
          if (granted && projectId === this.currentProject) {
            const resume = this.pendingAuthOpen?.target.project === projectId ? this.pendingAuthOpen : null;
            this.pendingAuthOpen = null;
            if (resume) this.openQueue.enqueue(resume);
            await this.reloadProject(false);
          }
          return granted;
        },
      }),
    );
  }

  async reloadProject(keepSelection: boolean): Promise<void> {
    const projectId = this.currentProject;
    if (!projectId) return;
    const token = ++this.loadToken;
    if (!keepSelection) {
      this.stopWatch();
      this.setMode("loading");
      this.opts.overlayEl.replaceChildren(
        buildStateView({ iconName: this.opts.emptyIcon, title: this.opts.loadingTitle, desc: this.projCtrl.nameOf(projectId), loading: true }),
      );
    }
    const result = await this.opts.loadProject(projectId, keepSelection, token);
    if (this.isStale(token, projectId)) return;
    if (result === "unauthorized") { this.showUnauthorized(projectId); return; }
    if (result !== "ready") return;

    this.setMode("ready");
    this.startWatch(projectId, true);
    const queued = this.openQueue.take();
    if (queued && (!this.opts.canAcceptEvent || this.opts.canAcceptEvent(queued))) await this.opts.onExecuteOpen(queued);
    else await this.opts.onDefaultAfterLoad(projectId, keepSelection);
    this.pushViewNow();
  }

  async switchProject(projectId: string | null): Promise<void> {
    this.deferredProject = undefined;
    this.currentProject = projectId;
    this.opts.onProjectReset?.();
    if (!projectId) {
      this.stopWatch();
      this.clearView();
      this.setMode("empty-projects");
      this.opts.overlayEl.replaceChildren(
        buildStateView({ iconName: this.opts.emptyIcon, title: "还没有打开的项目", desc: this.opts.emptyDesc }),
      );
      return;
    }
    await this.reloadProject(false);
  }

  private async handleOpen(event: OpenEvent): Promise<void> {
    if (this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event)) return;
    this.deferredProject = undefined;
    const targetProject = event.target.project;
    if (targetProject !== this.currentProject || this.mode !== "ready") {
      this.pendingAuthOpen = event;
      await this.projCtrl.ensureSelected(targetProject);
      this.currentProject = targetProject;
      this.opts.onProjectReset?.();
      this.openQueue.enqueue(event);
      await this.reloadProject(false);
      if (this.mode === "ready") this.pendingAuthOpen = null;
      return;
    }
    this.pendingAuthOpen = null;
    await this.opts.onExecuteOpen(event);
    this.pushViewNow();
  }

  dispose(): void {
    this.offOpen?.();
    this.offVis();
    this.stopWatch();
    this.clearView();
    this.projCtrl.dispose();
    document.removeEventListener("selectionchange", this.onSelection);
    window.removeEventListener("pagehide", this.onPageHide);
  }
}

export const currentSelectionText = (): string | undefined => {
  const raw = window.getSelection?.()?.toString().trim();
  return raw ? raw.slice(0, 4000) : undefined;
};

export function bindWidthBreakpoint(target: HTMLElement, ctx: PluginContext, breakpoint: number, onChange: (isNarrow: boolean) => void): () => void {
  let narrow = window.innerWidth < breakpoint;
  const sync = (w: number) => { const n = w < breakpoint; if (n !== narrow) { narrow = n; onChange(n); } };
  const ro = new ResizeObserver((e) => sync(e[0]?.contentRect.width ?? window.innerWidth));
  ro.observe(target);
  const off = ctx.ui.onFrame((f) => sync(f.width));
  return () => { ro.disconnect(); off(); };
}
