import type { PluginContext, WorkspaceProject } from "../sdk/deskmate.ts";
import { el, icon, iconButton } from "./icons.ts";

export const SELECTED_PROJECT_KEY = "selectedProject";

/**
 * 管理项目列表读取、上次选中项目记忆（存 ctx.data）以及未授权引导视图。
 */
export class ProjectController {
  private readonly ctx: PluginContext;
  projects: WorkspaceProject[] = [];
  selectedId: string | null = null;
  readonly selectEl: HTMLSelectElement;
  readonly wrapEl: HTMLElement;
  private readonly onChangeCb: (projectId: string | null) => void;

  constructor(ctx: PluginContext, onChange: (projectId: string | null) => void) {
    this.ctx = ctx;
    this.onChangeCb = onChange;

    this.wrapEl = el("div", "proj-picker");
    const folderIc = icon("folder", "ic-sm proj-picker-ic");
    this.selectEl = document.createElement("select");
    this.selectEl.className = "proj-select";
    this.selectEl.setAttribute("aria-label", "选择项目");
    this.selectEl.title = "切换当前项目";
    const chevron = icon("chevron-down", "ic-xs proj-picker-caret");
    this.wrapEl.append(folderIc, this.selectEl, chevron);

    this.selectEl.addEventListener("change", () => {
      const next = this.selectEl.value || null;
      if (next === this.selectedId) return;
      this.selectedId = next;
      if (next) void this.ctx.data.write(SELECTED_PROJECT_KEY, next).catch(() => {});
      this.onChangeCb(next);
    });

    // 另一张页面（文件 ↔ Git）切换项目时自动同步
    this.ctx.data.onChange?.((key) => {
      if (key !== SELECTED_PROJECT_KEY && key !== null) return;
      void this.syncFromData();
    });
  }

  async init(): Promise<string | null> {
    const [projects, saved] = await Promise.all([
      this.ctx.workspace.projects().catch(() => [] as WorkspaceProject[]),
      this.ctx.data.read(SELECTED_PROJECT_KEY).catch(() => null),
    ]);
    this.projects = projects;
    const savedId = typeof saved === "string" ? saved : null;
    const found = savedId && projects.some((p) => p.id === savedId) ? savedId : projects[0]?.id ?? null;
    this.selectedId = found;
    this.renderOptions();
    if (found && found !== savedId) {
      void this.ctx.data.write(SELECTED_PROJECT_KEY, found).catch(() => {});
    }
    return this.selectedId;
  }

  selectedProject(): WorkspaceProject | undefined {
    return this.projects.find((p) => p.id === this.selectedId);
  }

  private async syncFromData(): Promise<void> {
    const saved = await this.ctx.data.read(SELECTED_PROJECT_KEY).catch(() => null);
    if (typeof saved !== "string" || saved === this.selectedId) return;
    if (!this.projects.some((p) => p.id === saved)) return;
    this.selectedId = saved;
    this.selectEl.value = saved;
    this.onChangeCb(saved);
  }

  private renderOptions(): void {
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
    if (this.selectedId) this.selectEl.value = this.selectedId;
  }
}

/** 构造未授权时的说明与「请求访问」视图。 */
export function buildAuthGate(opts: {
  projectName: string;
  onRequest: () => Promise<boolean>;
}): HTMLElement {
  const wrap = el("div", "state-center");
  const card = el("div", "auth-card");

  const badge = el("div", "auth-icon");
  badge.appendChild(icon("shield", "ic-lg"));

  const title = el("h2", "auth-title", "需要你同意才能访问此项目");
  const desc = el(
    "p",
    "auth-desc",
    `「工作区」插件需要只读访问「${opts.projectName}」的文件与 Git 状态。发起授权请求后，Deskmate 会弹出授权卡由你决定，第一版只看不改。`,
  );

  const caps = el("div", "auth-caps");
  const capFile = el("span", "auth-cap-pill");
  capFile.append(icon("folder", "ic-xs"), document.createTextNode("文件只读"));
  const capGit = el("span", "auth-cap-pill");
  capGit.append(icon("git-branch", "ic-xs"), document.createTextNode("Git 只读"));
  caps.append(capFile, capGit);

  const feedback = el("p", "auth-feedback");
  feedback.hidden = true;

  const idleLabel = `向 Deskmate 请求只读访问「${opts.projectName}」`;
  const btn = iconButton(
    "lock-open",
    idleLabel,
    () => {
      btn.disabled = true;
      btn.title = "等待你在授权卡中确认…";
      btn.setAttribute("aria-label", "等待你在授权卡中确认");
      feedback.className = "auth-feedback is-pending";
      feedback.textContent = "已发起授权请求，等待你点头…";
      feedback.hidden = false;
      void opts
        .onRequest()
        .then((granted) => {
          if (!granted) {
            btn.disabled = false;
            btn.title = idleLabel;
            btn.setAttribute("aria-label", idleLabel);
            feedback.className = "auth-feedback";
            feedback.textContent = "本次未获授权（若刚拒绝过，系统会有 10 分钟冷却期）。";
            feedback.hidden = false;
          }
        })
        .catch(() => {
          btn.disabled = false;
          btn.title = idleLabel;
          btn.setAttribute("aria-label", idleLabel);
          feedback.className = "auth-feedback";
          feedback.textContent = "未能发起授权请求，请稍后再试。";
          feedback.hidden = false;
        });
    },
    "auth-req-btn",
  );
  btn.replaceChildren(icon("lock-open", "ic-md"));

  card.append(badge, title, desc, caps, btn, feedback);
  wrap.appendChild(card);
  return wrap;
}

/** 构造空状态 / 提示卡片（如暂无项目、非 Git 仓库、二进制或超大文件）。 */
export function buildEmptyCard(opts: {
  iconName: Parameters<typeof icon>[0];
  title: string;
  desc: string;
  meta?: string;
}): HTMLElement {
  const wrap = el("div", "state-center");
  const card = el("div", "empty-card");
  const ic = el("div", "empty-icon");
  ic.appendChild(icon(opts.iconName, "ic-lg"));
  const h = el("h3", "empty-title", opts.title);
  const p = el("p", "empty-desc", opts.desc);
  card.append(ic, h, p);
  if (opts.meta) {
    card.appendChild(el("div", "empty-meta mono", opts.meta));
  }
  wrap.appendChild(card);
  return wrap;
}
