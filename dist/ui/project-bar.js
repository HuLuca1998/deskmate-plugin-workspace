import { el, icon, iconButton } from "./icons.js";
export const SELECTED_PROJECT_KEY = "selectedProject";
/** 项目列表读取、选中记忆（存 ctx.data）与程序化切项目。 */
export class ProjectController {
    ctx;
    projects = [];
    selectedId = null;
    selectEl;
    wrapEl;
    onChangeCb;
    constructor(ctx, onChange) {
        this.ctx = ctx;
        this.onChangeCb = onChange;
        this.wrapEl = el("div", "proj-picker");
        this.selectEl = document.createElement("select");
        this.selectEl.className = "proj-select";
        this.selectEl.setAttribute("aria-label", "选择项目");
        this.selectEl.title = "切换当前项目";
        this.wrapEl.append(icon("folder", "ic-xs proj-picker-ic"), this.selectEl, icon("chevron-down", "ic-xs proj-picker-caret"));
        this.selectEl.addEventListener("change", () => {
            const next = this.selectEl.value || null;
            if (next === this.selectedId)
                return;
            this.selectedId = next;
            if (next)
                void this.ctx.data.write(SELECTED_PROJECT_KEY, next).catch(() => { });
            this.onChangeCb(next);
        });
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
        this.renderOptions();
        if (this.selectedId && this.selectedId !== savedId) {
            void this.ctx.data.write(SELECTED_PROJECT_KEY, this.selectedId).catch(() => { });
        }
        return this.selectedId;
    }
    async ensureSelected(projectId) {
        if (!this.projects.some((p) => p.id === projectId)) {
            const latest = await this.ctx.workspace.projects().catch(() => null);
            if (latest) {
                this.projects = latest;
                this.renderOptions();
            }
        }
        const changed = this.selectedId !== projectId;
        this.selectedId = projectId;
        if (this.projects.some((p) => p.id === projectId))
            this.selectEl.value = projectId;
        if (changed)
            void this.ctx.data.write(SELECTED_PROJECT_KEY, projectId).catch(() => { });
        return changed;
    }
    nameOf(projectId) {
        return this.projects.find((p) => p.id === projectId)?.name ?? projectId;
    }
    async syncFromData() {
        const saved = await this.ctx.data.read(SELECTED_PROJECT_KEY).catch(() => null);
        if (typeof saved !== "string" || saved === this.selectedId)
            return;
        if (!this.projects.some((p) => p.id === saved)) {
            const latest = await this.ctx.workspace.projects().catch(() => null);
            if (latest) {
                this.projects = latest;
                this.renderOptions();
            }
        }
        if (!this.projects.some((p) => p.id === saved))
            return;
        this.selectedId = saved;
        this.selectEl.value = saved;
        this.onChangeCb(saved);
    }
    renderOptions() {
        this.selectEl.replaceChildren();
        if (this.projects.length === 0) {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "暂无项目";
            this.selectEl.appendChild(opt);
            this.selectEl.disabled = true;
            return;
        }
        this.selectEl.disabled = false;
        for (const proj of this.projects) {
            const opt = document.createElement("option");
            opt.value = proj.id;
            opt.textContent = proj.name;
            this.selectEl.appendChild(opt);
        }
        if (this.selectedId)
            this.selectEl.value = this.selectedId;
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
