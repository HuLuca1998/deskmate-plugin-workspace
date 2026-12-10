/**
 * Git 视图中栏列表组件：
 * - ChangesListView：虚拟化未提交改动列表，分组头显示真实计数（formatCount），点文件经 ctx.open 在预览视图看 Diff；
 * - HistoryListView：虚拟化提交历史列表，底部支持分页「加载更早」，点提交在右栏展示详情。
 */
import { shouldAutoLoadMore } from "../core/branch-history.ts";
import { baseName, formatCount, formatRelativeTime, parentDir, shortOid } from "../core/format.ts";
import type { ChangeItem, ClassifiedGitStatus } from "../core/git-status.ts";
import type { SelectedDiffTarget } from "../core/git-view.ts";
import type { WorkspaceCommit } from "../sdk/deskmate.ts";
import { el, icon, iconButton, type IconName } from "./icons.ts";
import { buildStateView } from "./page-runtime.ts";
import { VirtualList } from "./virtual-list.ts";

export type ChangeListEntry =
  | { kind: "group"; section: ChangeItem["section"]; title: string; count: number }
  | { kind: "item"; item: ChangeItem };

export type HistoryListEntry =
  | { kind: "commit"; commit: WorkspaceCommit }
  | { kind: "pager"; hasMore: boolean; loading: boolean; count: number; error?: string };

const CHANGE_ROW_HEIGHT = 30;
const COMMIT_ROW_HEIGHT = 40;

export class ChangesListView {
  readonly rootEl = el("div", "git-vlist changes-vlist");
  private vlist: VirtualList<ChangeListEntry> | null = null;
  private selected: SelectedDiffTarget | null = null;
  private readonly onSelect: (target: SelectedDiffTarget) => void;
  private readonly onScroll: (top: number) => void;

  constructor(onSelect: (target: SelectedDiffTarget) => void, onScroll: (top: number) => void) {
    this.onSelect = onSelect;
    this.onScroll = onScroll;
    this.rootEl.addEventListener("scroll", () => this.onScroll(this.rootEl.scrollTop), { passive: true });
  }

  get scrollTop(): number { return this.rootEl.scrollTop; }
  setScrollTop(top: number): void { this.rootEl.scrollTop = Math.max(0, top); }

  update(classified: ClassifiedGitStatus, selected: SelectedDiffTarget | null, preserveScroll = true): void {
    this.selected = selected;
    const entries: ChangeListEntry[] = [];
    const groups: [ChangeItem["section"], string, ChangeItem[]][] = [
      ["unmerged", "合并冲突", classified.unmerged],
      ["staged", "已暂存", classified.staged],
      ["unstaged", "未暂存", classified.unstaged],
      ["untracked", "未跟踪", classified.untracked],
    ];
    for (const [section, title, items] of groups) {
      if (items.length === 0) continue;
      entries.push({ kind: "group", section, title, count: items.length });
      for (const item of items) entries.push({ kind: "item", item });
    }
    this.rootEl.classList.toggle("is-empty", entries.length === 0);
    if (entries.length === 0) {
      this.disposeVList();
      this.rootEl.replaceChildren(
        buildStateView({
          iconName: "git-diff",
          title: "工作区很干净",
          desc: "当前没有未提交的改动。",
        }),
      );
      return;
    }
    if (!this.vlist) {
      this.rootEl.replaceChildren();
      this.vlist = new VirtualList<ChangeListEntry>({
        container: this.rootEl,
        rowHeight: CHANGE_ROW_HEIGHT,
        overscan: 6,
        renderRow: (e) => this.renderRow(e),
        onClick: (e) => {
          if (e.kind !== "item") return;
          const it = e.item;
          this.onSelect({ path: it.path, section: it.section, ...(it.origPath ? { origPath: it.origPath } : {}) });
        },
      });
    }
    this.vlist.setItems(entries, preserveScroll);
  }

  setSelected(selected: SelectedDiffTarget | null): void {
    this.selected = selected;
    this.vlist?.patchMounted((node, entry) => {
      if (entry.kind !== "item") return;
      node.classList.toggle("is-active", selected?.path === entry.item.path && selected?.section === entry.item.section);
    });
  }

  dispose(): void { this.disposeVList(); }
  private disposeVList(): void { this.vlist?.dispose(); this.vlist = null; }

  private renderRow(entry: ChangeListEntry): HTMLElement {
    if (entry.kind === "group") {
      const head = el("div", `group-head is-vhead group-${entry.section}`);
      head.append(el("span", "group-title", entry.title), el("span", "group-count mono", formatCount(entry.count)));
      return head;
    }
    const item = entry.item;
    const active = this.selected?.path === item.path && this.selected?.section === item.section;
    const row = document.createElement("button");
    row.type = "button";
    row.className = `change-row${active ? " is-active" : ""}${item.section === "unmerged" ? " is-conflict" : ""}`;
    row.title = item.origPath ? `${item.origPath} → ${item.path}（点击在预览视图看改动）` : `${item.path}（点击在预览视图看改动）`;
    row.appendChild(el("span", `git-badge mono tone-${item.tone}`, item.badge));
    const pathLine = el("span", "change-path-line");
    pathLine.appendChild(el("span", "change-name", baseName(item.path)));
    const dir = parentDir(item.path);
    if (dir) pathLine.appendChild(el("span", "change-dir mono", dir));
    row.appendChild(pathLine);
    if (item.added !== null || item.deleted !== null) {
      const stat = el("span", "change-stat mono");
      if (item.added) stat.appendChild(el("span", "stat-add", `+${item.added}`));
      if (item.deleted) stat.appendChild(el("span", "stat-del", `−${item.deleted}`));
      row.appendChild(stat);
    }
    return row;
  }
}

export interface HistoryBranchBanner {
  icon: IconName;
  label: string;
  title: string;
  isForeign: boolean;
  compareText?: string;
  compareTitle?: string;
  loading?: boolean;
}

export class HistoryListView {
  readonly rootEl = el("div", "history-pane");
  private readonly narrowBannerEl = el("div", "history-narrow-banner");
  private readonly listEl = el("div", "git-vlist history-vlist");
  private vlist: VirtualList<HistoryListEntry> | null = null;
  private selectedOid: string | null = null;
  private hasCompare = false;
  private uniqueOids: ReadonlySet<string> = new Set();
  private hasMore = false;
  private loadingMore = false;
  private hasError = false;
  private readonly onSelectCommit: (commit: WorkspaceCommit) => void;
  private readonly onLoadMore: () => void;
  private readonly onScroll: (top: number) => void;
  private readonly onReturnCurrent: () => void;

  constructor(
    onSelectCommit: (commit: WorkspaceCommit) => void,
    onLoadMore: () => void,
    onScroll: (top: number) => void,
    onReturnCurrent: () => void,
  ) {
    this.onSelectCommit = onSelectCommit;
    this.onLoadMore = onLoadMore;
    this.onScroll = onScroll;
    this.onReturnCurrent = onReturnCurrent;
    this.narrowBannerEl.hidden = true;
    this.rootEl.append(this.narrowBannerEl, this.listEl);
    this.listEl.addEventListener("scroll", () => {
      this.onScroll(this.listEl.scrollTop);
      if (
        shouldAutoLoadMore({
          scrollTop: this.listEl.scrollTop,
          clientHeight: this.listEl.clientHeight,
          scrollHeight: this.listEl.scrollHeight,
          hasMore: this.hasMore,
          loading: this.loadingMore,
          hasError: this.hasError,
        })
      ) {
        this.onLoadMore();
      }
    }, { passive: true });
  }

  get scrollTop(): number { return this.listEl.scrollTop; }
  setScrollTop(top: number): void { this.listEl.scrollTop = Math.max(0, top); }

  update(opts: {
    isSubdir: boolean;
    commits: readonly WorkspaceCommit[];
    selectedOid: string | null;
    hasMore: boolean;
    loadingMore: boolean;
    banner?: HistoryBranchBanner;
    hasCompare?: boolean;
    uniqueOids?: ReadonlySet<string>;
    error?: string;
    preserveScroll?: boolean;
  }): void {
    this.selectedOid = opts.selectedOid;
    this.hasCompare = Boolean(opts.hasCompare);
    this.uniqueOids = opts.uniqueOids ?? new Set();
    this.hasMore = opts.hasMore;
    this.loadingMore = opts.loadingMore;
    this.hasError = Boolean(opts.error);
    this.renderNarrowBanner(opts.banner);
    this.listEl.classList.toggle("is-switching", Boolean(opts.banner?.loading));

    if (opts.isSubdir) {
      this.disposeVList();
      this.listEl.replaceChildren(buildStateView({
        iconName: "git-commit", tone: "warn", title: "子目录项目不展示整仓提交历史",
        desc: "当前项目位于 Git 仓库子目录中，仅展示此目录的改动与 Diff。",
      }));
      return;
    }
    if (opts.commits.length === 0) {
      this.disposeVList();
      this.listEl.replaceChildren(opts.error
        ? buildStateView({ iconName: "alert", tone: "danger", title: "读取提交历史失败", desc: opts.error })
        : buildStateView({ iconName: "git-commit", title: "暂无提交历史", desc: "该分支目前还没有提交记录。" }));
      return;
    }
    const entries: HistoryListEntry[] = opts.commits.map((commit) => ({ kind: "commit", commit }));
    entries.push({
      kind: "pager",
      hasMore: opts.hasMore,
      loading: opts.loadingMore,
      count: opts.commits.length,
      ...(opts.error ? { error: opts.error } : {}),
    });
    if (!this.vlist) {
      this.listEl.replaceChildren();
      this.vlist = new VirtualList<HistoryListEntry>({
        container: this.listEl,
        rowHeight: COMMIT_ROW_HEIGHT,
        overscan: 6,
        renderRow: (e) => this.renderRow(e),
        onClick: (e) => { if (e.kind === "commit") this.onSelectCommit(e.commit); },
      });
    }
    this.vlist.setItems(entries, opts.preserveScroll ?? true);
  }

  private renderNarrowBanner(banner?: HistoryBranchBanner): void {
    if (!banner) {
      this.narrowBannerEl.hidden = true;
      return;
    }
    this.narrowBannerEl.hidden = false;
    this.narrowBannerEl.classList.toggle("is-foreign", banner.isForeign);
    const chip = el("span", `history-branch-pill mono${banner.isForeign ? " is-foreign" : ""}`);
    chip.title = banner.title;
    chip.append(icon(banner.icon, "ic-xs"), el("span", "", banner.label));
    const nodes: HTMLElement[] = [chip];
    if (banner.compareText) {
      const cmp = el("span", "history-cmp-pill mono", banner.compareText);
      if (banner.compareTitle) cmp.title = banner.compareTitle;
      nodes.push(cmp);
    }
    if (banner.isForeign) {
      const back = document.createElement("button");
      back.type = "button";
      back.className = "return-current-btn";
      back.title = "回到当前检出分支的提交历史";
      back.append(icon("corner-up-left", "ic-xs"), el("span", "", "回当前"));
      back.addEventListener("click", () => this.onReturnCurrent());
      nodes.push(back);
    }
    this.narrowBannerEl.replaceChildren(...nodes);
  }

  setSelectedOid(oid: string | null): void {
    this.selectedOid = oid;
    this.vlist?.patchMounted((node, entry) => {
      if (entry.kind === "commit") node.classList.toggle("is-active", oid === entry.commit.oid);
    });
  }

  dispose(): void { this.disposeVList(); }
  private disposeVList(): void { this.vlist?.dispose(); this.vlist = null; }

  private renderRow(entry: HistoryListEntry): HTMLElement {
    if (entry.kind === "pager") {
      const pager = el("div", "history-pager");
      if (entry.hasMore) {
        const moreBtn = iconButton("more-down", "加载更早提交", () => { if (!entry.loading) this.onLoadMore(); }, "pager-ibtn");
        moreBtn.disabled = entry.loading;
        const hint = entry.error
          ? `加载失败：${entry.error}`
          : entry.loading
            ? "正在加载更早提交…"
            : `已加载 ${formatCount(entry.count, { partial: true })}`;
        pager.append(moreBtn, el("span", `pager-hint mono${entry.error ? " tone-danger" : ""}`, hint));
      } else {
        pager.appendChild(el("span", "pager-hint mono", `已显示全部 ${formatCount(entry.count)} 条提交`));
      }
      return pager;
    }
    const c = entry.commit;
    const isUnique = this.hasCompare && this.uniqueOids.has(c.oid);
    const isShared = this.hasCompare && !isUnique;
    const row = document.createElement("button");
    row.type = "button";
    row.className = `commit-row${this.selectedOid === c.oid ? " is-active" : ""}${isUnique ? " is-unique" : ""}${isShared ? " is-shared" : ""}`;
    row.title = `${c.oid}\n${c.subject}${isUnique ? "\n（仅此分支独有的提交）" : ""}`;
    const dotWrap = el("span", "commit-dot-col");
    if (c.parents.length > 1) {
      dotWrap.appendChild(icon("git-merge", `ic-xs commit-merge-ic${isUnique ? " is-unique" : ""}`));
    } else {
      dotWrap.appendChild(el("span", `commit-dot${isUnique ? " is-unique" : isShared ? " is-shared" : ""}`));
    }
    const main = el("span", "commit-main");
    const sub = el("span", "commit-sub");
    sub.append(
      el("span", "commit-oid mono", shortOid(c.oid)),
      el("span", "commit-author", c.author),
      el("span", "commit-time", formatRelativeTime(c.time)),
    );
    main.append(el("span", "commit-subject", c.subject || "(无提交说明)"), sub);
    row.append(dotWrap, main);
    return row;
  }
}
