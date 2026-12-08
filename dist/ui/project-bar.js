import { clampPopoverLeft } from "../core/files-state.js";
import { el, icon, iconButton } from "./icons.js";
export const SELECTED_PROJECT_KEY = "selectedProject";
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
/** 自绘项目选择器（键盘可用、与主题一致、打开时刷新项目列表、选中记忆存 ctx.data）。 */
export class ProjectController {
    ctx;
    projects = [];
    selectedId = null;
    wrapEl;
    triggerBtn;
    labelEl;
    popover = null;
    popSeq = 0;
    onChangeCb;
    onDocClick;
    constructor(ctx, onChange) {
        this.ctx = ctx;
        this.onChangeCb = onChange;
        this.wrapEl = el("div", "proj-picker");
        this.triggerBtn = document.createElement("button");
        this.triggerBtn.type = "button";
        this.triggerBtn.className = "proj-trigger";
        this.triggerBtn.setAttribute("role", "combobox");
        this.triggerBtn.setAttribute("aria-haspopup", "listbox");
        this.triggerBtn.setAttribute("aria-expanded", "false");
        this.triggerBtn.setAttribute("aria-label", "选择项目");
        this.triggerBtn.title = "切换当前项目";
        this.labelEl = el("span", "proj-label", "暂无项目");
        this.triggerBtn.append(icon("folder", "ic-xs proj-picker-ic"), this.labelEl, icon("chevron-down", "ic-xs proj-picker-caret"));
        this.wrapEl.appendChild(this.triggerBtn);
        this.triggerBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (this.popover)
                this.closeMenu();
            else
                void this.openMenu();
        });
        this.triggerBtn.addEventListener("keydown", (ev) => {
            if (ev.key === "ArrowDown" || ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                if (!this.popover)
                    void this.openMenu();
            }
            else if (ev.key === "Escape" && this.popover) {
                ev.preventDefault();
                this.closeMenu();
            }
        });
        this.onDocClick = (ev) => {
            if (this.popover && !this.popover.contains(ev.target) && !this.wrapEl.contains(ev.target)) {
                this.closeMenu();
            }
        };
        document.addEventListener("click", this.onDocClick);
        this.ctx.data.onChange?.((key) => {
            if (key === SELECTED_PROJECT_KEY || key === null)
                void this.syncFromData();
        });
    }
    async init() {
        const [projects, saved] = await Promise.all([
            this.ctx.workspace.projects().catch(() => []),
            this.ctx.data.read(SELECTED_PROJECT_KEY).catch(() => null),
        ]);
        this.projects = projects;
        const savedId = typeof saved === "string" ? saved : null;
        this.selectedId = savedId && projects.some((p) => p.id === savedId) ? savedId : projects[0]?.id ?? null;
        this.syncTrigger();
        if (this.selectedId && this.selectedId !== savedId) {
            void this.ctx.data.write(SELECTED_PROJECT_KEY, this.selectedId).catch(() => { });
        }
        return this.selectedId;
    }
    async ensureSelected(projectId) {
        if (!this.projects.some((p) => p.id === projectId)) {
            const latest = await this.ctx.workspace.projects().catch(() => null);
            if (latest)
                this.projects = latest;
        }
        const changed = this.selectedId !== projectId;
        this.selectedId = projectId;
        this.syncTrigger();
        if (changed)
            void this.ctx.data.write(SELECTED_PROJECT_KEY, projectId).catch(() => { });
        return changed;
    }
    nameOf(projectId) {
        return this.projects.find((p) => p.id === projectId)?.name ?? projectId;
    }
    dispose() {
        this.closeMenu(true);
        document.removeEventListener("click", this.onDocClick);
    }
    syncTrigger() {
        const cur = this.selectedId ? this.projects.find((p) => p.id === this.selectedId) : undefined;
        this.labelEl.textContent = cur?.name ?? (this.projects.length ? this.projects[0].name : "暂无项目");
        this.triggerBtn.disabled = this.projects.length === 0;
    }
    closeMenu(immediate = false) {
        this.popSeq++;
        this.triggerBtn.setAttribute("aria-expanded", "false");
        if (!this.popover)
            return;
        const pop = this.popover;
        this.popover = null;
        if (immediate)
            pop.remove();
        else
            dismissPopover(pop);
    }
    async openMenu() {
        const seq = ++this.popSeq;
        const latest = await this.ctx.workspace.projects().catch(() => null);
        if (seq !== this.popSeq)
            return;
        if (latest) {
            this.projects = latest;
            this.syncTrigger();
        }
        if (this.projects.length === 0)
            return;
        const pop = el("div", "proj-popover");
        pop.setAttribute("role", "listbox");
        pop.setAttribute("aria-label", "项目列表");
        const rect = this.triggerBtn.getBoundingClientRect();
        pop.style.left = `${clampPopoverLeft(rect.left, window.innerWidth, 210)}px`;
        pop.style.top = `${rect.bottom + 4}px`;
        const opts = [];
        for (const proj of this.projects) {
            const active = proj.id === this.selectedId;
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `proj-opt${active ? " is-active" : ""}`;
            btn.setAttribute("role", "option");
            btn.setAttribute("aria-selected", String(active));
            btn.append(icon("folder", "ic-xs"), el("span", "proj-opt-name", proj.name));
            btn.addEventListener("click", () => this.choose(proj.id));
            pop.appendChild(btn);
            opts.push(btn);
        }
        pop.addEventListener("keydown", (ev) => {
            const idx = opts.indexOf(document.activeElement);
            if (ev.key === "Escape") {
                ev.preventDefault();
                this.closeMenu();
                this.triggerBtn.focus();
            }
            else if (ev.key === "ArrowDown") {
                ev.preventDefault();
                opts[(idx + 1) % opts.length]?.focus();
            }
            else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                opts[(idx - 1 + opts.length) % opts.length]?.focus();
            }
            else if (ev.key === "Home") {
                ev.preventDefault();
                opts[0]?.focus();
            }
            else if (ev.key === "End") {
                ev.preventDefault();
                opts[opts.length - 1]?.focus();
            }
        });
        document.body.appendChild(pop);
        this.popover = pop;
        this.triggerBtn.setAttribute("aria-expanded", "true");
        const activeIdx = Math.max(0, this.projects.findIndex((p) => p.id === this.selectedId));
        opts[activeIdx]?.focus();
    }
    choose(next) {
        this.closeMenu();
        this.triggerBtn.focus();
        if (next === this.selectedId)
            return;
        this.selectedId = next;
        this.syncTrigger();
        void this.ctx.data.write(SELECTED_PROJECT_KEY, next).catch(() => { });
        this.onChangeCb(next);
    }
    async syncFromData() {
        const saved = await this.ctx.data.read(SELECTED_PROJECT_KEY).catch(() => null);
        if (typeof saved !== "string" || saved === this.selectedId)
            return;
        if (!this.projects.some((p) => p.id === saved)) {
            const latest = await this.ctx.workspace.projects().catch(() => null);
            if (latest)
                this.projects = latest;
        }
        if (!this.projects.some((p) => p.id === saved))
            return;
        this.selectedId = saved;
        this.syncTrigger();
        this.onChangeCb(saved);
    }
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
    card.append(badge, el("h3", "state-title", opts.title));
    if (opts.desc)
        card.appendChild(el("p", "state-desc", opts.desc));
    if (opts.meta) {
        const metaEl = el("div", "state-meta mono", opts.meta);
        metaEl.title = opts.meta;
        card.appendChild(metaEl);
    }
    if (opts.extra)
        for (const node of opts.extra)
            card.appendChild(node);
    wrap.appendChild(card);
    return wrap;
}
export function buildAuthGate(opts) {
    const caps = el("div", "auth-caps");
    for (const [ic, label] of [["folder", "文件只读"], ["git-branch", "Git 只读"]]) {
        const pill = el("span", "auth-cap-pill");
        pill.append(icon(ic, "ic-xs"), document.createTextNode(label));
        caps.appendChild(pill);
    }
    const feedback = el("p", "auth-feedback");
    feedback.hidden = true;
    const idleLabel = `允许「工作区」只读访问「${opts.projectName}」`;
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
        iconName: "shield", tone: "accent", title: "需要你同意才能访问此项目",
        desc: opts.pendingHint
            ? `允许只读访问「${opts.projectName}」后，会自动为你打开 ${opts.pendingHint}。`
            : `允许「工作区」只读访问「${opts.projectName}」的文件与 Git 状态，只看不改。`,
        extra: [caps, btn, feedback],
    });
    view.querySelector(".state-card")?.classList.add("auth-card");
    return view;
}
