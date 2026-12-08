/** 文件页与 Git 页共用宿主：项目切换、未授权续开、监听省电、onOpen 合批与视图状态广播。 */
                                                        
import { shouldStartWatch } from "../core/git-view.js";
import { OpenQueue } from "../core/open-follow.js";
                                                                                                      
                                           
import { buildAuthGate, buildStateView, ProjectController } from "./project-bar.js";

                                  
                     
                         
                      
                    
                       
                                                 
                                                 
                                                         
                                       
                              
                                                                                                                         
                                                                                   
                                                     
                                                                             
                                                
                                   
 

export class WorkspacePageHost {
           ctx               ;
           projCtrl                   ;
  mode = "loading";
  currentProject                = null;
  loadToken = 0;

                   opts                 ;
                   openQueue = new OpenQueue();
          pendingAuthOpen                   = null;
          initializing = true;
          unwatch                      = null;
          watchedProject                = null;
          broadcastTimer                                       = null;
          lastPayload = "";
                   offOpen             ;
                   offVis            ;
                   onSelection = () => this.scheduleView(150);
                   onPageHide = () => this.clearView();

  constructor(opts                 ) {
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
      if (!this.currentProject || this.mode !== "ready") return;
      this.startWatch(this.currentProject);
      this.pushViewNow();
      this.opts.onVisibleRefresh(this.currentProject);
    });
  }

  async start(extraInit                      )                {
    const [initialProject] = await Promise.all([this.projCtrl.init(), extraInit ? extraInit() : Promise.resolve()]);
    this.initializing = false;
    const early = this.openQueue.take();
    if (early && (!this.opts.canAcceptEvent || this.opts.canAcceptEvent(early))) await this.handleOpen(early);
    else await this.switchProject(initialProject);
  }

  setMode(next        )       { this.mode = next; this.opts.onModeChange(next); }
  isStale(token        , projectId        )          { return token !== this.loadToken || projectId !== this.currentProject; }

  startWatch(projectId        )       {
    const visible = this.ctx.ui.visible();
    if (!visible) { this.stopWatch(); return; }
    if (!shouldStartWatch(this.watchedProject, projectId, visible)) return;
    this.stopWatch();
    this.watchedProject = projectId;
    this.unwatch = this.ctx.workspace.watch(projectId, (n) => this.opts.onInvalidation(projectId, n));
  }

  stopWatch()       { this.unwatch?.(); this.unwatch = null; this.watchedProject = null; }

  pushViewNow()       {
    if (this.broadcastTimer !== null) { clearTimeout(this.broadcastTimer); this.broadcastTimer = null; }
    if (!this.ctx.ui.visible()) { this.clearView(); return; }
    const next = this.opts.readView();
    const raw = next ? JSON.stringify(next) : "null";
    if (raw === this.lastPayload) return;
    this.lastPayload = raw;
    void this.ctx.broadcast?.("view", next).catch(() => {});
  }

  scheduleView(delayMs = 150)       {
    if (this.broadcastTimer !== null) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = setTimeout(() => { this.broadcastTimer = null; this.pushViewNow(); }, delayMs);
  }

  clearView()       {
    if (this.broadcastTimer !== null) { clearTimeout(this.broadcastTimer); this.broadcastTimer = null; }
    if (this.lastPayload === "null") return;
    this.lastPayload = "null";
    void this.ctx.broadcast?.("view", null).catch(() => {});
  }

  showUnauthorized(projectId        )       {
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

  async reloadProject(keepSelection         )                {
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
    this.startWatch(projectId);
    const queued = this.openQueue.take();
    if (queued && (!this.opts.canAcceptEvent || this.opts.canAcceptEvent(queued))) await this.opts.onExecuteOpen(queued);
    else await this.opts.onDefaultAfterLoad(projectId, keepSelection);
    this.pushViewNow();
  }

  async switchProject(projectId               )                {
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

          async handleOpen(event           )                {
    if (this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event)) return;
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

  dispose()       {
    this.offOpen?.();
    this.offVis();
    this.stopWatch();
    this.clearView();
    document.removeEventListener("selectionchange", this.onSelection);
    window.removeEventListener("pagehide", this.onPageHide);
  }
}

export const currentSelectionText = ()                     => {
  const raw = window.getSelection?.()?.toString().trim();
  return raw ? raw.slice(0, 4000) : undefined;
};

export function bindWidthBreakpoint(target             , ctx               , breakpoint        , onChange                             )             {
  let narrow = window.innerWidth < breakpoint;
  const sync = (w        ) => { const n = w < breakpoint; if (n !== narrow) { narrow = n; onChange(n); } };
  const ro = new ResizeObserver((e) => sync(e[0]?.contentRect.width ?? window.innerWidth));
  ro.observe(target);
  const off = ctx.ui.onFrame((f) => sync(f.width));
  return () => { ro.disconnect(); off(); };
}
