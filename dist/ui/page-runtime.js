import { shouldStartWatch } from "../core/git-view.js";
import { OpenQueue } from "../core/open-follow.js";
import { GIT_STATUS_TOPIC, parseSessionGitStatus, readLruEntry, VIEW_REPORT_TOPIC, writeLruEntry, } from "../core/session-state.js";
import { el, icon, iconButton } from "./icons.js";
/** 退场动效清理：给弹层加 .is-closing（进场 × 0.6、ease-in），动画结束后移除节点。 */
export function dismissPopover(pop) {
    if (!pop || !pop.isConnected)
        return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        pop.remove();
        return;
    }
    pop.classList.add("is-closing");
    let removed = false;
    const finish = () => { if (!removed) {
        removed = true;
        pop.remove();
    } };
    pop.addEventListener("animationend", finish, { once: true });
    setTimeout(finish, 220);
}
/** 统一状态卡语言：空态、加载态、未授权态、缺失/出错态共用一套排版与语义徽标。 */
export function buildStateView(opts) {
    const tone = opts.tone ?? "neutral";
    const wrap = el("div", "state-center");
    const card = el("div", `state-card is-${tone}`);
    const badge = el("div", `state-badge is-${tone}`);
    if (opts.loading) {
        const dots = el("span", "state-dots");
        dots.setAttribute("aria-hidden", "true");
        dots.append(el("i"), el("i"), el("i"));
        badge.appendChild(dots);
    }
    else {
        badge.appendChild(icon(opts.iconName, "ic-md"));
    }
    const copy = el("div", "state-copy");
    copy.appendChild(el("h3", "state-title", opts.title));
    if (opts.desc)
        copy.appendChild(el("p", "state-desc", opts.desc));
    if (opts.meta) {
        const metaEl = el("div", "state-meta mono", opts.meta);
        metaEl.title = opts.meta;
        copy.appendChild(metaEl);
    }
    card.append(badge, copy);
    if (opts.extra)
        for (const node of opts.extra)
            card.appendChild(node);
    wrap.appendChild(card);
    return wrap;
}
/** 统一未授权卡：展示只读范围与圆钮，窄宽（200px）与低高（160px）均自适应不裁切。 */
export function buildAuthGate(opts) {
    const caps = el("div", "auth-caps");
    for (const [ic, label] of [["folder", "文件只读"], ["git-branch", "Git 只读"]]) {
        const pill = el("span", "auth-cap-pill");
        pill.append(icon(ic, "ic-xs"), document.createTextNode(label));
        caps.appendChild(pill);
    }
    const feedback = el("p", "auth-feedback");
    feedback.hidden = true;
    const idleLabel = "允许「工作区」只读访问当前项目";
    const btn = iconButton("lock-open", idleLabel, () => {
        btn.disabled = true;
        btn.title = "等待你在授权卡中确认…";
        btn.setAttribute("aria-label", "等待你在授权卡中确认");
        feedback.className = "auth-feedback is-pending";
        feedback.textContent = "已发起授权请求，等待你点头…";
        feedback.hidden = false;
        void opts.onRequest().then((granted) => {
            if (granted)
                return;
            btn.disabled = false;
            btn.title = idleLabel;
            btn.setAttribute("aria-label", idleLabel);
            feedback.className = "auth-feedback";
            feedback.textContent = "本次未获授权（若刚拒绝过，系统会有 10 分钟冷却期）。";
        }).catch(() => {
            btn.disabled = false;
            btn.title = idleLabel;
            btn.setAttribute("aria-label", idleLabel);
            feedback.className = "auth-feedback";
            feedback.textContent = "未能发起授权请求，请稍后再试。";
        });
    }, "auth-req-btn");
    btn.replaceChildren(icon("lock-open", "ic-md"));
    const view = buildStateView({
        iconName: "shield",
        tone: "accent",
        title: "需要你同意才能访问此项目",
        desc: opts.pendingHint
            ? `允许只读访问后，会自动为你打开 ${opts.pendingHint}。`
            : "允许「工作区」只读访问当前项目的文件与 Git 状态，只看不改。",
        extra: [caps, btn, feedback],
    });
    view.querySelector(".state-card")?.classList.add("auth-card");
    return view;
}
/** 读出当前视图所属的对话与项目；优先取 SDK 1.9 提供的 ctx.view，缺失时兜底读 URL 参数。 */
export function resolveViewContext(ctx, fallbackId) {
    if (ctx.view?.session && ctx.view?.project)
        return ctx.view;
    const q = new URLSearchParams(location.search);
    const session = q.get("session")?.trim();
    const project = q.get("project")?.trim();
    const id = q.get("view")?.trim() || fallbackId;
    return session && project ? { id, session, project } : null;
}
export class SessionViewHost {
    ctx;
    viewId;
    viewCtx;
    mode = "loading";
    loadToken = 0;
    opts;
    openQueue = new OpenQueue();
    pendingAuthOpen = null;
    initializing = true;
    deferredLoad = false;
    unwatch = null;
    initResyncTimer = null;
    watchedProject = null;
    broadcastTimer = null;
    lastPayload = "";
    lastSharedGitAt = 0;
    gitStaggerTimer = null;
    offOpen;
    offVis;
    offGitStatus;
    onSelection = () => this.scheduleView(150);
    onPageHide = () => this.clearView();
    constructor(opts) {
        this.opts = opts;
        this.ctx = opts.ctx;
        this.viewId = opts.viewId;
        this.viewCtx = resolveViewContext(opts.ctx, opts.viewId);
        document.addEventListener("selectionchange", this.onSelection);
        window.addEventListener("pagehide", this.onPageHide);
        this.offOpen = this.ctx.onOpen?.((event) => {
            if (!this.viewCtx || event.target.project !== this.viewCtx.project)
                return;
            if (this.opts.acceptsTarget && !this.opts.acceptsTarget(event.target))
                return;
            if (!this.initializing && this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event))
                return;
            if (this.initializing || this.mode === "loading") {
                this.openQueue.enqueue(event);
                return;
            }
            if (this.mode === "unauthorized") {
                this.pendingAuthOpen = event;
                this.showUnauthorized();
                return;
            }
            void this.handleOpen(event);
        });
        this.offGitStatus = this.ctx.onMessage(GIT_STATUS_TOPIC, (raw) => {
            if (!this.viewCtx)
                return;
            const parsed = parseSessionGitStatus(raw, this.viewCtx.session, this.viewCtx.project);
            if (!parsed)
                return;
            this.lastSharedGitAt = Date.now();
            if (this.gitStaggerTimer !== null) {
                clearTimeout(this.gitStaggerTimer);
                this.gitStaggerTimer = null;
            }
            this.opts.onGitStatus?.(parsed.status);
        });
        this.offVis = this.ctx.ui.onVisibility((vis) => {
            if (!vis) {
                this.stopWatch();
                this.clearView();
                return;
            }
            if (!this.viewCtx)
                return;
            if (this.deferredLoad) {
                this.deferredLoad = false;
                void this.reload(false);
                return;
            }
            if (this.mode !== "ready")
                return;
            this.startWatch(this.viewCtx.project, false);
            this.pushViewNow();
        });
    }
    get session() { return this.viewCtx?.session ?? ""; }
    get project() { return this.viewCtx?.project ?? ""; }
    async start(extraInit) {
        if (extraInit)
            await extraInit();
        this.initializing = false;
        if (!this.viewCtx) {
            this.setMode("no-context");
            this.opts.overlayEl.replaceChildren(buildStateView({
                iconName: this.opts.emptyIcon,
                title: "请在对话工作台中打开此视图",
                desc: "该视图绑定具体对话与项目，打开任意对话后可从顶栏唤起。",
            }));
            return;
        }
        // 后台预载的不可见页面暂不发目录/Git/文件请求，等首次可见再加载
        if (!this.ctx.ui.visible()) {
            this.deferredLoad = true;
            return;
        }
        await this.reload(false);
    }
    setMode(next) { this.mode = next; this.opts.onModeChange(next); }
    isStale(token) { return token !== this.loadToken; }
    /**
     * 同会话去重拉取 git status：
     * - 三个视图同时可见时，Git 视图 delay=0 先拉并广播，树（70ms）与预览（130ms）收到广播则跳过重复请求；
     * - 仅开一个视图时，延迟到达后自己拉取并广播，不影响体验。
     */
    requestGitStatus(staggerMs = 0, dedupWindowMs = 450) {
        if (!this.viewCtx)
            return Promise.resolve(null);
        if (Date.now() - this.lastSharedGitAt < dedupWindowMs)
            return Promise.resolve(null);
        const { session, project } = this.viewCtx;
        const run = async () => {
            if (Date.now() - this.lastSharedGitAt < dedupWindowMs)
                return null;
            try {
                const status = await this.ctx.git.status(project);
                this.lastSharedGitAt = Date.now();
                this.opts.onGitStatus?.(status);
                void this.ctx.broadcast(GIT_STATUS_TOPIC, { session, project, status }).catch(() => { });
                return status;
            }
            catch {
                return null;
            }
        };
        if (staggerMs <= 0)
            return run();
        return new Promise((resolve) => {
            if (this.gitStaggerTimer !== null)
                clearTimeout(this.gitStaggerTimer);
            this.gitStaggerTimer = setTimeout(() => {
                this.gitStaggerTimer = null;
                void run().then(resolve);
            }, staggerMs);
        });
    }
    /** 直接广播自己刚拿到的 git status（例如 Git 视图与 numstat 并发拉完后共享给树和预览）。 */
    shareGitStatus(status) {
        if (!this.viewCtx)
            return;
        this.lastSharedGitAt = Date.now();
        void this.ctx.broadcast(GIT_STATUS_TOPIC, {
            session: this.viewCtx.session,
            project: this.viewCtx.project,
            status,
        }).catch(() => { });
    }
    /** 打开目标到同一对话的工作台视图里。 */
    openInSession(target) {
        if (!this.viewCtx)
            return;
        void this.ctx.open(target, { session: this.viewCtx.session }).catch(() => { });
    }
    startWatch(projectId, skipInitialResync = false) {
        const visible = this.ctx.ui.visible();
        if (!visible) {
            this.stopWatch();
            return;
        }
        if (!shouldStartWatch(this.watchedProject, projectId, visible))
            return;
        this.stopWatch();
        this.watchedProject = projectId;
        let skipFirst = skipInitialResync;
        if (skipFirst) {
            this.initResyncTimer = setTimeout(() => { skipFirst = false; this.initResyncTimer = null; }, 2000);
        }
        this.unwatch = this.ctx.workspace.watch(projectId, (n) => {
            if (skipFirst && n.resyncRequired && n.epoch === 0 && n.seq === 0) {
                skipFirst = false;
                if (this.initResyncTimer !== null) {
                    clearTimeout(this.initResyncTimer);
                    this.initResyncTimer = null;
                }
                return;
            }
            this.opts.onInvalidation(projectId, n);
        });
    }
    stopWatch() {
        if (this.initResyncTimer !== null) {
            clearTimeout(this.initResyncTimer);
            this.initResyncTimer = null;
        }
        this.unwatch?.();
        this.unwatch = null;
        this.watchedProject = null;
    }
    pushViewNow() {
        if (this.broadcastTimer !== null) {
            clearTimeout(this.broadcastTimer);
            this.broadcastTimer = null;
        }
        if (!this.viewCtx || !this.ctx.ui.visible() || this.mode !== "ready") {
            this.clearView();
            return;
        }
        const detail = this.opts.readView();
        if (!detail) {
            this.clearView();
            return;
        }
        const report = {
            session: this.viewCtx.session,
            view: this.viewId,
            project: this.viewCtx.project,
            active: true,
            ...detail,
        };
        const raw = JSON.stringify(report);
        if (raw === this.lastPayload)
            return;
        this.lastPayload = raw;
        void this.ctx.broadcast(VIEW_REPORT_TOPIC, report).catch(() => { });
    }
    scheduleView(delayMs = 150) {
        if (this.broadcastTimer !== null)
            clearTimeout(this.broadcastTimer);
        this.broadcastTimer = setTimeout(() => { this.broadcastTimer = null; this.pushViewNow(); }, delayMs);
    }
    clearView() {
        if (this.broadcastTimer !== null) {
            clearTimeout(this.broadcastTimer);
            this.broadcastTimer = null;
        }
        if (!this.viewCtx)
            return;
        const report = {
            session: this.viewCtx.session,
            view: this.viewId,
            project: this.viewCtx.project,
            active: false,
        };
        const raw = JSON.stringify(report);
        if (raw === this.lastPayload)
            return;
        this.lastPayload = raw;
        void this.ctx.broadcast(VIEW_REPORT_TOPIC, report).catch(() => { });
    }
    showUnauthorized() {
        if (!this.viewCtx)
            return;
        this.stopWatch();
        this.setMode("unauthorized");
        this.clearView();
        const hint = this.pendingAuthOpen ? this.opts.pendingHint?.(this.pendingAuthOpen) : undefined;
        const projectId = this.viewCtx.project;
        this.opts.overlayEl.replaceChildren(buildAuthGate({
            ...(hint ? { pendingHint: hint } : {}),
            onRequest: async () => {
                const granted = await this.ctx.workspace.request(projectId);
                if (granted) {
                    const resume = this.pendingAuthOpen;
                    this.pendingAuthOpen = null;
                    if (resume)
                        this.openQueue.enqueue(resume);
                    await this.reload(false);
                }
                return granted;
            },
        }));
    }
    async reload(keepSelection) {
        if (!this.viewCtx)
            return;
        const projectId = this.viewCtx.project;
        const token = ++this.loadToken;
        if (!keepSelection) {
            this.stopWatch();
            this.setMode("loading");
        }
        const result = await this.opts.loadView(projectId, keepSelection, token);
        if (this.isStale(token))
            return;
        if (result === "unauthorized") {
            this.showUnauthorized();
            return;
        }
        if (result !== "ready")
            return;
        this.setMode("ready");
        this.startWatch(projectId, true);
        const queued = this.openQueue.take();
        if (queued && this.opts.onExecuteOpen && (!this.opts.canAcceptEvent || this.opts.canAcceptEvent(queued))) {
            await this.opts.onExecuteOpen(queued);
        }
        else if (this.opts.onDefaultAfterLoad) {
            await this.opts.onDefaultAfterLoad(projectId, keepSelection);
        }
        this.pushViewNow();
    }
    async handleOpen(event) {
        if (this.opts.canAcceptEvent && !this.opts.canAcceptEvent(event))
            return;
        this.deferredLoad = false;
        if (this.mode !== "ready") {
            this.pendingAuthOpen = event;
            this.openQueue.enqueue(event);
            await this.reload(false);
            if (this.mode === "ready")
                this.pendingAuthOpen = null;
            return;
        }
        this.pendingAuthOpen = null;
        if (this.opts.onExecuteOpen)
            await this.opts.onExecuteOpen(event);
        this.pushViewNow();
    }
    dispose() {
        if (this.gitStaggerTimer !== null)
            clearTimeout(this.gitStaggerTimer);
        this.offOpen?.();
        this.offVis();
        this.offGitStatus();
        this.stopWatch();
        this.clearView();
        document.removeEventListener("selectionchange", this.onSelection);
        window.removeEventListener("pagehide", this.onPageHide);
    }
}
/** 封装带防抖的按对话 / 按项目 LRU-50 状态持久化，防止频繁滚动写盘。 */
export class PersistedBucket {
    ctx;
    storageKey;
    entryKey;
    parse;
    rawCache = null;
    timer = null;
    constructor(ctx, storageKey, entryKey, parse) {
        this.ctx = ctx;
        this.storageKey = storageKey;
        this.entryKey = entryKey;
        this.parse = parse;
    }
    async load() {
        if (!this.entryKey)
            return undefined;
        this.rawCache = await this.ctx.data.read(this.storageKey).catch(() => null);
        return readLruEntry(this.rawCache, this.entryKey, this.parse);
    }
    save(data, delayMs = 260) {
        if (!this.entryKey)
            return;
        if (this.timer !== null)
            clearTimeout(this.timer);
        const commit = () => {
            this.timer = null;
            this.rawCache = writeLruEntry(this.rawCache, this.entryKey, data, this.parse);
            void this.ctx.data.write(this.storageKey, this.rawCache).catch(() => { });
        };
        if (delayMs <= 0)
            commit();
        else
            this.timer = setTimeout(commit, delayMs);
    }
    dispose() {
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}
export const currentSelectionText = () => {
    const raw = window.getSelection?.()?.toString().trim();
    return raw ? raw.slice(0, 4000) : undefined;
};
/** 监听自身 iframe 宽高变化（支持按宽与按高双重断点排版），挂载时立即同步一次初始尺寸。 */
export function observeSize(target, ctx, onChange) {
    let lastW = -1;
    let lastH = -1;
    const sync = (w, h) => {
        const rw = Math.round(w);
        const rh = Math.round(h);
        if (rw <= 0 || rh <= 0 || (rw === lastW && rh === lastH))
            return;
        lastW = rw;
        lastH = rh;
        onChange({ width: rw, height: rh });
    };
    sync(window.innerWidth, window.innerHeight);
    const ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (rect)
            sync(rect.width, rect.height);
    });
    ro.observe(target);
    const off = ctx.ui.onFrame((f) => sync(f.width, f.height));
    return () => { ro.disconnect(); off(); };
}
