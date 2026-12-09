import { baseName, formatRelativeTime, parentDir, shortOid } from "../core/format.ts";
import type { BranchSummary, ChangeItem, ClassifiedGitStatus } from "../core/git-status.ts";
import {
  describeUpstream, formatWorktreeSummary, partitionRefs, type SelectedDiffTarget,
} from "../core/git-view.ts";
import type { WorkspaceCommit, WorkspaceRef, WorkspaceRepo, WorkspaceStash, WorkspaceWorktree } from "../sdk/deskmate.ts";
import { el, icon, iconButton } from "./icons.ts";
import { buildStateView } from "./project-bar.ts";
import { VirtualList } from "./virtual-list.ts";

export type ChangeListEntry =
  | { kind: "group"; section: ChangeItem["section"]; title: string; count: number }
  | { kind: "item"; item: ChangeItem };

export type HistoryListEntry =
  | { kind: "commit"; commit: WorkspaceCommit }
  | { kind: "pager"; hasMore: boolean; loading: boolean; count: number; error?: string };

const CHANGE_ROW_HEIGHT = 36;
const COMMIT_ROW_HEIGHT = 46;

/** 顶栏：当前分支、常驻 ↓N ↑M（窄屏也不藏）与子目录标记。 */
export function renderBranchSummary(container: HTMLElement, branch: BranchSummary, repo: WorkspaceRepo | null): void {
  container.replaceChildren();
  const branchPill = el("span", "branch-pill mono");
  branchPill.title = branch.oid ? `HEAD ${branch.oid}` : "当前分支";
  branchPill.append(icon("git-branch", "ic-xs"), el("span", "", branch.label));
  container.appendChild(branchPill);

  if (branch.upstream) {
    const ab = el("span", `ab-pill mono${branch.behind > 0 || branch.ahead > 0 ? " is-diverged" : ""}`, `↓${branch.behind} ↑${branch.ahead}`);
    ab.title = `上游 ${branch.upstream}：落后 ${branch.behind}，领先 ${branch.ahead}`;
    container.appendChild(ab);
  }
  if (repo?.subdir) {
    const subTag = el("span", "subdir-pill", "子目录");
    subTag.title = "当前项目位于 Git 仓库子目录中，仅展示此目录的状态与 Diff";
    container.appendChild(subTag);
  }
}

/** 虚拟化改动列表（本地栏上半部：冲突最上、已暂存、未暂存、未跟踪）。 */
export class ChangesListView {
  readonly rootEl = el("div", "git-vlist changes-vlist");
  private vlist: VirtualList<ChangeListEntry> | null = null;
  private selected: SelectedDiffTarget | null = null;
  private readonly onSelect: (target: SelectedDiffTarget) => void;

  constructor(onSelect: (target: SelectedDiffTarget) => void) { this.onSelect = onSelect; }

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
      this.rootEl.replaceChildren(el("div", "clean-strip", "工作区很干净，暂无未提交改动"));
      return;
    }
    if (!this.vlist) {
      this.rootEl.replaceChildren();
      this.vlist = new VirtualList<ChangeListEntry>({
        container: this.rootEl, rowHeight: CHANGE_ROW_HEIGHT, overscan: 6,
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
      head.append(el("span", "group-title", entry.title), el("span", "group-count mono", String(entry.count)));
      return head;
    }
    const item = entry.item;
    const active = this.selected?.path === item.path && this.selected?.section === item.section;
    const row = document.createElement("button");
    row.type = "button";
    row.className = `change-row${active ? " is-active" : ""}${item.section === "unmerged" ? " is-conflict" : ""}`;
    row.title = item.origPath ? `${item.origPath} → ${item.path}` : item.path;
    row.appendChild(el("span", `git-badge mono tone-${item.tone}`, item.badge));
    const col = el("span", "change-path-col");
    col.appendChild(el("span", "change-name", baseName(item.path)));
    const dir = parentDir(item.path);
    if (dir) col.appendChild(el("span", "change-dir mono", dir));
    row.appendChild(col);
    if (item.added !== null || item.deleted !== null) {
      const stat = el("span", "change-stat mono");
      if (item.added) stat.appendChild(el("span", "stat-add", `+${item.added}`));
      if (item.deleted) stat.appendChild(el("span", "stat-del", `−${item.deleted}`));
      row.appendChild(stat);
    }
    return row;
  }
}

/** 虚拟化提交历史列表（线上栏下半部：每页 50 条，「加载更早」）。 */
export class HistoryListView {
  readonly rootEl = el("div", "git-vlist history-vlist");
  private vlist: VirtualList<HistoryListEntry> | null = null;
  private selectedOid: string | null = null;
  private readonly onSelectCommit: (commit: WorkspaceCommit) => void;
  private readonly onLoadMore: () => void;

  constructor(onSelectCommit: (commit: WorkspaceCommit) => void, onLoadMore: () => void) {
    this.onSelectCommit = onSelectCommit;
    this.onLoadMore = onLoadMore;
  }

  update(opts: {
    isSubdir: boolean; commits: readonly WorkspaceCommit[]; selectedOid: string | null;
    hasMore: boolean; loadingMore: boolean; error?: string; preserveScroll?: boolean;
  }): void {
    this.selectedOid = opts.selectedOid;
    if (opts.isSubdir) {
      this.disposeVList();
      this.rootEl.replaceChildren(buildStateView({
        iconName: "git-commit", tone: "warn", title: "子目录项目不展示整仓历史",
        desc: "仅当项目根目录是 Git 工作树根时展示整仓历史与远端分支。",
      }));
      return;
    }
    if (opts.commits.length === 0) {
      this.disposeVList();
      this.rootEl.replaceChildren(opts.error
        ? buildStateView({ iconName: "alert", tone: "danger", title: "读取提交历史失败", desc: opts.error })
        : buildStateView({ iconName: "git-commit", title: "暂无提交历史", desc: "当前分支还没有任何提交记录。" }));
      return;
    }
    const entries: HistoryListEntry[] = opts.commits.map((commit) => ({ kind: "commit", commit }));
    entries.push({ kind: "pager", hasMore: opts.hasMore, loading: opts.loadingMore, count: opts.commits.length, ...(opts.error ? { error: opts.error } : {}) });
    if (!this.vlist) {
      this.rootEl.replaceChildren();
      this.vlist = new VirtualList<HistoryListEntry>({
        container: this.rootEl, rowHeight: COMMIT_ROW_HEIGHT, overscan: 6,
        renderRow: (e) => this.renderRow(e),
        onClick: (e) => { if (e.kind === "commit") this.onSelectCommit(e.commit); },
      });
    }
    this.vlist.setItems(entries, opts.preserveScroll ?? true);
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
        const hint = entry.error ? `加载失败：${entry.error}` : entry.loading ? "正在加载…" : `已加载 ${entry.count} 条`;
        // 按钮放左边：宿主在每个面板右下角浮着「固定到桌面」，放右边会被它盖住点不到
        pager.append(moreBtn, el("span", `pager-hint mono${entry.error ? " tone-danger" : ""}`, hint));
      } else {
        pager.appendChild(el("span", "pager-hint mono", `已显示全部 ${entry.count} 条提交`));
      }
      return pager;
    }
    const c = entry.commit;
    const row = document.createElement("button");
    row.type = "button";
    row.className = `commit-row${this.selectedOid === c.oid ? " is-active" : ""}`;
    row.title = `${c.oid}\n${c.subject}`;
    const dotWrap = el("span", "commit-dot-col");
    dotWrap.appendChild(c.parents.length > 1 ? icon("git-merge", "ic-xs commit-merge-ic") : el("span", "commit-dot"));
    const main = el("span", "commit-main");
    const sub = el("span", "commit-sub");
    sub.append(el("span", "commit-oid mono", shortOid(c.oid)), el("span", "commit-author", c.author), el("span", "commit-time", formatRelativeTime(c.time)));
    main.append(el("span", "commit-subject", c.subject || "(无提交说明)"), sub);
    row.append(dotWrap, main);
    return row;
  }
}

function buildGroupHead(title: string, count: number, ic: Parameters<typeof icon>[0]): HTMLElement {
  const head = el("div", "group-head");
  const left = el("span", "group-title-with-ic");
  left.append(icon(ic, "ic-xs"), el("span", "", title));
  head.append(left, el("span", "group-count mono", String(count)));
  return head;
}

/** 本地栏下半部：本地分支、工作树（当前高亮）与 Stash。 */
export function renderLocalMeta(
  container: HTMLElement,
  opts: {
    repo: WorkspaceRepo | null; refs: readonly WorkspaceRef[]; worktrees: readonly WorkspaceWorktree[];
    stashes: readonly WorkspaceStash[]; refsError?: string; wtError?: string; stashError?: string;
  },
): void {
  container.replaceChildren();
  if (opts.repo?.subdir) {
    container.appendChild(el("div", "ref-empty", "子目录模式仅展示当前目录改动与 Diff。"));
    return;
  }
  const { local } = partitionRefs(opts.refs);
  const frag = document.createDocumentFragment();

  const brGroup = el("div", "ref-group");
  brGroup.appendChild(buildGroupHead("本地分支", local.length, "git-branch"));
  if (opts.refsError) brGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.refsError}`));
  else if (local.length === 0) brGroup.appendChild(el("div", "ref-empty", "无本地分支"));
  else for (const r of local) {
    const row = el("div", `ref-row${r.current ? " is-current" : ""}`);
    row.appendChild(el("span", `ref-dot${r.current ? " is-on" : ""}`));
    const name = el("span", "ref-name mono", r.name);
    name.title = `${r.name} (${shortOid(r.oid)})`;
    row.appendChild(name);
    if (r.current) row.appendChild(el("span", "ref-tag is-primary", "当前"));
    if (r.gone) row.appendChild(el("span", "ref-tag tone-danger", "上游已删"));
    else if (r.behind) row.appendChild(el("span", "ref-tag mono tone-warn", `落后 ${r.behind}`));
    else if (r.ahead) row.appendChild(el("span", "ref-tag mono tone-ok", `领先 ${r.ahead}`));
    else if (!r.current) row.appendChild(el("span", "ref-oid mono", shortOid(r.oid)));
    brGroup.appendChild(row);
  }
  frag.appendChild(brGroup);

  const wtGroup = el("div", "ref-group");
  wtGroup.appendChild(buildGroupHead("工作树", opts.worktrees.length, "layers"));
  if (opts.wtError) wtGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.wtError}`));
  else if (opts.worktrees.length === 0) wtGroup.appendChild(el("div", "ref-empty", "无工作树信息"));
  else for (const wt of opts.worktrees) {
    const cur = wt.current;
    const summary = formatWorktreeSummary(wt);
    const row = el("div", `ref-row is-multi${cur ? " is-current" : ""}`);
    const top = el("div", "ref-row-top");
    top.appendChild(el("span", "ref-name mono", summary.title));
    if (cur) top.appendChild(el("span", "ref-tag is-primary", "当前"));
    else if (summary.flags.length) top.appendChild(el("span", "ref-tag tone-warn", summary.flags.join(" · ")));
    const sub = el("div", "ref-sub mono", wt.name);
    sub.title = wt.name;
    row.append(top, sub);
    wtGroup.appendChild(row);
  }
  frag.appendChild(wtGroup);

  const stGroup = el("div", "ref-group");
  stGroup.appendChild(buildGroupHead("Stash", opts.stashes.length, "archive"));
  if (opts.stashError) stGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.stashError}`));
  else if (opts.stashes.length === 0) stGroup.appendChild(el("div", "ref-empty", "暂无 Stash 记录"));
  else for (const st of opts.stashes) {
    const row = el("div", "ref-row is-multi");
    const top = el("div", "ref-row-top");
    top.append(el("span", "ref-name mono", st.ref), el("span", "ref-oid", formatRelativeTime(st.time)));
    const sub = el("div", "ref-sub", st.subject);
    sub.title = st.subject;
    row.append(top, sub);
    stGroup.appendChild(row);
  }
  frag.appendChild(stGroup);
  container.appendChild(frag);
}

/** 线上栏上半部：上游卡（分支、↓ ↑ 与分叉提示）+ 远程分支列表。 */
export function renderRemoteTop(
  container: HTMLElement,
  opts: { isSubdir: boolean; branch: BranchSummary; refs: readonly WorkspaceRef[]; refsError?: string },
): void {
  container.replaceChildren();
  const up = describeUpstream(opts.branch);
  const card = el("div", `upstream-card${up.diverged ? " is-diverged" : ""}`);
  const head = el("div", "upstream-card-head");
  const nameWrap = el("span", "upstream-card-name mono");
  nameWrap.append(icon("cloud", "ic-xs"), el("span", "", opts.branch.upstream ?? "无上游分支"));
  head.appendChild(nameWrap);
  if (opts.branch.upstream) {
    head.appendChild(el("span", `ab-pill mono${up.diverged ? " is-diverged" : ""}`, `↓${opts.branch.behind} ↑${opts.branch.ahead}`));
  }
  card.append(head, el("div", `upstream-card-hint${up.diverged ? " tone-warn" : ""}`, up.hint));
  container.appendChild(card);

  if (opts.isSubdir) return;
  const { remote } = partitionRefs(opts.refs);
  const group = el("div", "ref-group remote-refs-group");
  group.appendChild(buildGroupHead("远程分支", remote.length, "cloud"));
  if (opts.refsError) group.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.refsError}`));
  else if (remote.length === 0) group.appendChild(el("div", "ref-empty", "无远程分支"));
  else {
    const list = el("div", "remote-refs-list");
    for (const r of remote) {
      const row = el("div", "ref-row");
      const name = el("span", "ref-name mono", r.name);
      name.title = `${r.name} (${shortOid(r.oid)})`;
      row.append(name, el("span", "ref-oid mono", shortOid(r.oid)));
      list.appendChild(row);
    }
    group.appendChild(list);
  }
  container.appendChild(group);
}
