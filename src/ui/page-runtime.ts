/**
 * 三个会话视图（文件树 / 预览 / Git）共用的运行时基座：
 * - 固定绑定 ctx.view 带来的 session + project（不再包含项目选择器）；
 * - 可见性省电（不可见不拉数据不挂 watch）、onOpen 合批；
 * - 同会话内 git status 去重共享（交错领跑，避免三视图同时各拉一遍）；
 * - 统一状态卡与弹层退场动效。
 */
import { type ViewReport, viewKey } from "../core/agent-tools.ts";
import { shouldStartWatch } from "../core/git-view.ts";
import { OpenQueue } from "../core/open-follow.ts";
import {
  GIT_STATUS_TOPIC, parseSessionGitStatus, readLruEntry, writeLruEntry,
  type SessionViewId,
} from "../core/session-state.ts";
import type {
  OpenEvent, OpenTarget, PluginContext, ViewContext, WatchInterest, WorkspaceInvalidation, WorkspaceStatus,
} from "../sdk/deskmate.ts";
import { createWorkspace } from "../sdk/workspace.ts";
import { el, icon, type IconName } from "./icons.ts";

export type StateTone = "neutral" | "accent" | "warn" | "danger";

/** 退场动效清理：给弹层加 .is-closing（进场 × 0.6、ease-in），动画结束后移除节点。 */
export function dismissPopover(pop: HTMLElement | null): void {
  if (!pop || !pop.isConnected) return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) { pop.remove(); return; }
  pop.classList.add("is-closing");
  let removed = false;
  const finish = () => { if (!removed) { removed = true; pop.remove(); } };
  pop.addEventListener("animationend", finish, { once: true });
  setTimeout(finish, 220);
}

/** 统一状态卡语言：空态、加载态、缺失/出错态共用一套排版与语义徽标。 */
export function buildStateView(opts: {
  iconName: IconName;
  tone?: StateTone;
  title: string;
  desc?: string;
  meta?: string;
  loading?: boolean;
  extra?: HTMLElement[];
}): HTMLElement {
  const tone = opts.tone ?? "neutral";
  const wrap = el("div", "state-center");
  const card = el("div", `state-card is-${tone}`);
  const badge = el("div", `state-badge is-${tone}`);
  if (opts.loading) {
    const dots = el("span", "state-dots");
    dots.setAttribute("aria-hidden", "true");
    dots.append(el("i"), el("i"), el("i"));
    badge.appendChild(dots);
  } else {
    badge.appendChild(icon(opts.iconName, "ic-md"));
  }
  const copy = el("div", "state-copy");
  copy.appendChild(el("h3", "state-title", opts.title));
  if (opts.desc) copy.appendChild(el("p", "state-desc", opts.desc));
  if (opts.meta) {
    const metaEl = el("div", "state-meta mono", opts.meta);
    metaEl.title = opts.meta;
    copy.appendChild(metaEl);
  }
  card.append(badge, copy);
  if (opts.extra) for (const node of opts.extra) card.appendChild(node);
  wrap.appendChild(card);
  return wrap;
}

/** 读出当前视图所属的对话与项目；优先取 SDK 提供的 ctx.view，缺失时兜底读 URL 参数。 */
function resolveViewContext(ctx: PluginContext, fallbackId: SessionViewId): ViewContext | null {
  if (ctx.view?.session && ctx.view?.project) return ctx.view;
  const q = new URLSearchParams(location.search);
  const session = q.get("session")?.trim();
  const project = q.get("project")?.trim();
  const id = q.get("view")?.trim() || fallbackId;
  return session && project ? { id, session, project } : null;
}

interface SessionViewHostOptions {
  ctx: PluginContext;
  viewId: SessionViewId;
  overlayEl: HTMLElement;
  emptyIcon: IconName;
  acceptsTarget?: (target: OpenTarget) => boolean;
  canAcceptEvent?: (event: OpenEvent) => boolean;
  onModeChange: (mode: string) => void;
  loadView: (projectId: string, keepSelection: boolean, token: number) => Promise<"ready" | "other">;
  onDefaultAfterLoad?: (projectId: string, keepSelection: boolean) => Promise<void>;
  onExecuteOpen?: (event: OpenEvent) => Promise<void>;
  onInvalidation: (projectId: string, notice: WorkspaceInvalidation) => void;
  /** 看着时要盯的目录和文件（workspace.changes 每次查之前取） */
  watchInterest?: () => WatchInterest;
  /** 没就绪的状态里哪些也要盯着项目的变化（文件树的「空目录」：有文件了要自己出来） */
  watchInMode?: (mode: string) => boolean;
  onGitStatus?: (status: WorkspaceStatus) => void;
  readView: () => Omit<ViewReport, "session" | "view" | "project" | "active"> | null;
}

export class SessionViewHost {
  readonly ctx: PluginContext;
  readonly viewId: SessionViewId;
  readonly viewCtx: ViewContext | null;
  mode = "loading";
  loadToken = 0;

  private readonly api: ReturnType<typeof createWorkspace>;
  private readonly opts: SessionViewHostOptions;
  private readonly openQueue = new OpenQueue();
  private initializing = true;
  private deferredLoad = false;
  private unwatch: (() => void) | null = null;
  private initResyncTimer: ReturnType<typeof setTimeout> | null = null;
  private watchedProject: string | null = null;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPayload = "";
  private lastSharedGitAt = 0;
  private gitStaggerTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly offOpen: () => void;
  private readonly offVis: () => void;
  private readonly offGitStatus: () => void;
  private readonly onSelection = () => this.scheduleView(150);

  constructor(opts: SessionViewHostOptions) {
    this.opts = opts;
    this.ctx = opts.ctx;
    this.api = createWorkspace(opts.ctx);
    this.viewId = opts.viewId;
    this.viewCtx = resolveViewContext(opts.ctx, opts.viewId);
    document.addEventListener("selectionchange", this.onSelection);

    this.offOpen = this.ctx.onOpen((event) => {
      if (!this.viewCtx || event.target.project !== this.viewCtx.project) return;
      if (this.opts.acceptsTarget && !this.opts.acceptsTarget(event.target)) return;
      if (!this.initializing && this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event)) return;
      if (this.initializing || this.mode === "loading") { this.openQueue.enqueue(event); return; }
      void this.handleOpen(event);
    });

    this.offGitStatus = this.ctx.onMessage(GIT_STATUS_TOPIC, (raw) => {
      if (!this.viewCtx) return;
      const parsed = parseSessionGitStatus(raw, this.viewCtx.session, this.viewCtx.project);
      if (!parsed) return;
      this.lastSharedGitAt = Date.now();
      if (this.gitStaggerTimer !== null) { clearTimeout(this.gitStaggerTimer); this.gitStaggerTimer = null; }
      this.opts.onGitStatus?.(parsed.status);
    });

    this.offVis = this.ctx.ui.onVisibility((vis) => {
      if (!vis) { this.stopWatch(); this.clearView(); return; }
      if (!this.viewCtx) return;
      if (this.deferredLoad) {
        this.deferredLoad = false;
        void this.reload(false);
        return;
      }
      if (this.mode !== "ready") {
        if (this.opts.watchInMode?.(this.mode)) this.startWatch(this.viewCtx.project, false);
        return;
      }
      this.startWatch(this.viewCtx.project, false);
      this.pushViewNow();
    });
  }

  get session(): string { return this.viewCtx?.session ?? ""; }
  get project(): string { return this.viewCtx?.project ?? ""; }

  async start(extraInit?: () => Promise<void>): Promise<void> {
    if (extraInit) await extraInit();
    this.initializing = false;
    if (!this.viewCtx) {
      this.setMode("no-context");
      this.opts.overlayEl.replaceChildren(
        buildStateView({
          iconName: this.opts.emptyIcon,
          title: "请在对话工作台中打开此视图",
          desc: "该视图绑定具体对话与项目，打开任意对话后可从顶栏唤起。",
        }),
      );
      return;
    }
    // 后台预载的不可见页面暂不发目录/Git/文件请求，等首次可见再加载
    if (!this.ctx.ui.visible()) {
      this.deferredLoad = true;
      return;
    }
    await this.reload(false);
  }

  setMode(next: string): void { this.mode = next; this.opts.onModeChange(next); }
  isStale(token: number): boolean { return token !== this.loadToken; }

  /**
   * 同会话去重拉取 git status：
   * - 三个视图同时可见时，Git 视图 delay=0 先拉并广播，树（70ms）与预览（130ms）收到广播则跳过重复请求；
   * - 仅开一个视图时，延迟到达后自己拉取并广播，不影响体验。
   */
  requestGitStatus(staggerMs = 0, dedupWindowMs = 450): Promise<WorkspaceStatus | null> {
    if (!this.viewCtx) return Promise.resolve(null);
    if (Date.now() - this.lastSharedGitAt < dedupWindowMs) return Promise.resolve(null);
    const { session, project } = this.viewCtx;
    const run = async (): Promise<WorkspaceStatus | null> => {
      if (Date.now() - this.lastSharedGitAt < dedupWindowMs) return null;
      try {
        const status = await this.api.git.status(project);
        this.lastSharedGitAt = Date.now();
        this.opts.onGitStatus?.(status);
        void this.ctx.broadcast(GIT_STATUS_TOPIC, { session, project, status }).catch(() => {});
        return status;
      } catch {
        return null;
      }
    };
    if (staggerMs <= 0) return run();
    return new Promise((resolve) => {
      if (this.gitStaggerTimer !== null) clearTimeout(this.gitStaggerTimer);
      this.gitStaggerTimer = setTimeout(() => {
        this.gitStaggerTimer = null;
        void run().then(resolve);
      }, staggerMs);
    });
  }

  /** 直接广播自己刚拿到的 git status（例如 Git 视图与 numstat 并发拉完后共享给树和预览）。 */
  shareGitStatus(status: WorkspaceStatus): void {
    if (!this.viewCtx) return;
    this.lastSharedGitAt = Date.now();
    void this.ctx.broadcast(GIT_STATUS_TOPIC, {
      session: this.viewCtx.session,
      project: this.viewCtx.project,
      status,
    }).catch(() => {});
  }

  /**
   * 打开目标到同一对话的工作台视图里。宿主没接（没有能开它的视图、拒绝了）回 false——以前整个吞掉，
   * 点了只是行变高亮、别的什么都不发生；现在由各视图自己说一句。
   */
  async openInSession(target: OpenTarget): Promise<boolean> {
    if (!this.viewCtx) return false;
    try {
      await this.ctx.open(target, { session: this.viewCtx.session });
      return true;
    } catch (error) {
      console.warn("[workspace] 没能打开", target, error);
      return false;
    }
  }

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
    this.unwatch = this.api.workspace.watch(projectId, (n) => {
      if (skipFirst && n.resyncRequired && n.epoch === 0 && n.seq === 0) {
        skipFirst = false;
        if (this.initResyncTimer !== null) { clearTimeout(this.initResyncTimer); this.initResyncTimer = null; }
        return;
      }
      this.opts.onInvalidation(projectId, n);
    }, this.opts.watchInterest ? { interest: this.opts.watchInterest } : undefined);
  }

  stopWatch(): void {
    if (this.initResyncTimer !== null) { clearTimeout(this.initResyncTimer); this.initResyncTimer = null; }
    this.unwatch?.();
    this.unwatch = null;
    this.watchedProject = null;
  }

  pushViewNow(): void {
    if (this.broadcastTimer !== null) { clearTimeout(this.broadcastTimer); this.broadcastTimer = null; }
    if (!this.viewCtx || !this.ctx.ui.visible() || this.mode !== "ready") { this.clearView(); return; }
    const detail = this.opts.readView();
    if (!detail) { this.clearView(); return; }
    const report: ViewReport = {
      session: this.viewCtx.session,
      view: this.viewId,
      project: this.viewCtx.project,
      active: true,
      ...detail,
    };
    this.report(report);
  }

  /** 按对话报给宿主（插件接口 3.0 的 ctx.session）：agent 调 current_view 时按对话读；不在看了报 null */
  private report(report: ViewReport): void {
    const raw = JSON.stringify(report);
    if (raw === this.lastPayload) return;
    this.lastPayload = raw;
    void this.ctx.session.set(viewKey(this.viewId), report.active ? report : null, { session: report.session }).catch(() => {});
  }

  scheduleView(delayMs = 150): void {
    if (this.broadcastTimer !== null) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = setTimeout(() => { this.broadcastTimer = null; this.pushViewNow(); }, delayMs);
  }

  clearView(): void {
    if (this.broadcastTimer !== null) { clearTimeout(this.broadcastTimer); this.broadcastTimer = null; }
    if (!this.viewCtx) return;
    const report: ViewReport = {
      session: this.viewCtx.session,
      view: this.viewId,
      project: this.viewCtx.project,
      active: false,
    };
    this.report(report);
  }

  async reload(keepSelection: boolean): Promise<void> {
    if (!this.viewCtx) return;
    const projectId = this.viewCtx.project;
    const token = ++this.loadToken;
    if (!keepSelection) {
      this.stopWatch();
      this.setMode("loading");
    }
    const result = await this.opts.loadView(projectId, keepSelection, token);
    if (this.isStale(token)) return;
    if (result !== "ready") {
      if (this.opts.watchInMode?.(this.mode)) this.startWatch(projectId, true);
      return;
    }

    this.setMode("ready");
    this.startWatch(projectId, true);
    const queued = this.openQueue.take();
    if (queued && this.opts.onExecuteOpen && (!this.opts.canAcceptEvent || this.opts.canAcceptEvent(queued))) {
      await this.opts.onExecuteOpen(queued);
    } else if (this.opts.onDefaultAfterLoad) {
      await this.opts.onDefaultAfterLoad(projectId, keepSelection);
    }
    this.pushViewNow();
  }

  private async handleOpen(event: OpenEvent): Promise<void> {
    if (this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event)) return;
    this.deferredLoad = false;
    if (this.mode !== "ready") {
      this.openQueue.enqueue(event);
      await this.reload(false);
      return;
    }
    if (this.opts.onExecuteOpen) await this.opts.onExecuteOpen(event);
    this.pushViewNow();
  }

  dispose(): void {
    if (this.gitStaggerTimer !== null) clearTimeout(this.gitStaggerTimer);
    this.offOpen();
    this.offVis();
    this.offGitStatus();
    this.stopWatch();
    this.clearView();
    document.removeEventListener("selectionchange", this.onSelection);
  }
}

/** 封装带防抖的按对话 / 按项目 LRU-50 状态持久化，防止频繁滚动写盘。 */
export class PersistedBucket<T> {
  private readonly ctx: PluginContext;
  private readonly storageKey: string;
  private readonly entryKey: string;
  private readonly parse: (v: unknown) => T;
  private rawCache: unknown = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: PluginContext, storageKey: string, entryKey: string, parse: (v: unknown) => T) {
    this.ctx = ctx;
    this.storageKey = storageKey;
    this.entryKey = entryKey;
    this.parse = parse;
  }

  async load(): Promise<T | undefined> {
    if (!this.entryKey) return undefined;
    this.rawCache = await this.ctx.data.read(this.storageKey).catch(() => null);
    return readLruEntry(this.rawCache, this.entryKey, this.parse);
  }

  save(data: T, delayMs = 260): void {
    if (!this.entryKey) return;
    if (this.timer !== null) clearTimeout(this.timer);
    const commit = () => {
      this.timer = null;
      this.rawCache = writeLruEntry(this.rawCache, this.entryKey, data, this.parse);
      // 写失败要看得见：键名不合宿主的规矩时曾经一声不吭地丢了全部视图状态（找茬 2026-12-14）
      void this.ctx.data.write(this.storageKey, this.rawCache).catch((e: unknown) => console.warn("[workspace] 存视图状态失败", this.storageKey, e));
    };
    if (delayMs <= 0) commit();
    else this.timer = setTimeout(commit, delayMs);
  }

  dispose(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
  }
}

export const currentSelectionText = (): string | undefined => {
  const raw = window.getSelection?.()?.toString().trim();
  return raw ? raw.slice(0, 4000) : undefined;
};

/** 监听自身 iframe 宽高变化（支持按宽与按高双重断点排版），挂载时立即同步一次初始尺寸。 */
export function observeSize(
  target: HTMLElement,
  ctx: PluginContext,
  onChange: (size: { width: number; height: number }) => void,
): () => void {
  let lastW = -1;
  let lastH = -1;
  const sync = (w: number, h: number) => {
    const rw = Math.round(w);
    const rh = Math.round(h);
    if (rw <= 0 || rh <= 0 || (rw === lastW && rh === lastH)) return;
    lastW = rw; lastH = rh;
    onChange({ width: rw, height: rh });
  };
  sync(window.innerWidth, window.innerHeight);
  const ro = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect;
    if (rect) sync(rect.width, rect.height);
  });
  ro.observe(target);
  const off = ctx.ui.onFrame((f) => sync(f.width, f.height));
  return () => { ro.disconnect(); off(); };
}
