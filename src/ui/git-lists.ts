import { baseName, formatRelativeTime, parentDir, shortOid } from "../core/format.ts";
import type { BranchSummary, ChangeItem, ClassifiedGitStatus } from "../core/git-status.ts";
import { formatWorktreeSummary, partitionRefs, type SelectedDiffTarget } from "../core/git-view.ts";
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

/** 顶栏：当前分支、上游与 ↓N ↑M（纯只读展示）。 */
export function renderBranchSummary(
  container: HTMLElement,
  branchInfo: BranchSummary,
  repoInfo: WorkspaceRepo | null,
): void {
  container.replaceChildren();
  const branchPill = el("span", "branch-pill mono");
  branchPill.title = branchInfo.oid ? `HEAD ${branchInfo.oid}` : "当前分支";
  branchPill.append(icon("git-branch", "ic-xs"), el("span", "", branchInfo.label));
  container.appendChild(branchPill);

  if (branchInfo.upstream) {
    const up = el("span", "upstream-pill mono");
    up.title = `上游分支：${branchInfo.upstream}（只读显示）`;
    up.append(icon("cloud", "ic-xs"), el("span", "", branchInfo.upstream));
    container.appendChild(up);

    const ab = el(
      "span",
      `ab-pill mono${branchInfo.behind > 0 || branchInfo.ahead > 0 ? " is-diverged" : ""}`,
      `↓${branchInfo.behind} ↑${branchInfo.ahead}`,
    );
    ab.title = `落后上游 ${branchInfo.behind} 个提交，领先上游 ${branchInfo.ahead} 个提交`;
    container.appendChild(ab);
  } else {
    container.appendChild(el("span", "upstream-none", "无上游跟踪"));
  }

  if (repoInfo?.subdir) {
    const subTag = el("span", "subdir-pill", "子目录模式");
    subTag.title = "当前项目位于 Git 仓库子目录中，仅展示此目录的状态与 Diff";
    container.appendChild(subTag);
  }
}

/** 虚拟化改动列表：支持数千项改动流畅滚动，点选原地切 .is-active 不重建 DOM。 */
export class ChangesListView {
  readonly rootEl = el("div", "git-vlist");
  private vlist: VirtualList<ChangeListEntry> | null = null;
  private selected: SelectedDiffTarget | null = null;
  private readonly onSelect: (target: SelectedDiffTarget) => void;

  constructor(onSelect: (target: SelectedDiffTarget) => void) {
    this.onSelect = onSelect;
  }

  update(classified: ClassifiedGitStatus, selected: SelectedDiffTarget | null, preserveScroll = true): void {
    this.selected = selected;
    const entries: ChangeListEntry[] = [];
    const groups: [ChangeItem["section"], string, ChangeItem[]][] = [
      ["unmerged", "冲突", classified.unmerged],
      ["staged", "已暂存", classified.staged],
      ["unstaged", "未暂存", classified.unstaged],
      ["untracked", "未跟踪", classified.untracked],
    ];
    for (const [section, title, items] of groups) {
      if (items.length === 0) continue;
      entries.push({ kind: "group", section, title, count: items.length });
      for (const item of items) entries.push({ kind: "item", item });
    }
    if (entries.length === 0) {
      this.disposeVList();
      this.rootEl.replaceChildren(
        buildStateView({ iconName: "git-branch", title: "工作区很干净", desc: "当前没有未提交的改动或未跟踪文件。" }),
      );
      return;
    }
    if (!this.vlist) {
      this.rootEl.replaceChildren();
      this.vlist = new VirtualList<ChangeListEntry>({
        container: this.rootEl,
        rowHeight: CHANGE_ROW_HEIGHT,
        overscan: 6,
        renderRow: (entry) => this.renderRow(entry),
        onClick: (entry) => {
          if (entry.kind !== "item") return;
          const it = entry.item;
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
      const on = selected?.path === entry.item.path && selected?.section === entry.item.section;
      node.classList.toggle("is-active", on);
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
    row.className = `change-row${active ? " is-active" : ""}`;
    row.title = item.origPath ? `${item.origPath} → ${item.path}` : item.path;
    row.appendChild(el("span", `git-badge mono tone-${item.tone}`, item.badge));
    const textCol = el("span", "change-path-col");
    textCol.appendChild(el("span", "change-name", baseName(item.path)));
    const dir = parentDir(item.path);
    if (dir) textCol.appendChild(el("span", "change-dir mono", dir));
    row.appendChild(textCol);
    if (item.added !== null || item.deleted !== null) {
      const stat = el("span", "change-stat mono");
      if (item.added) stat.appendChild(el("span", "stat-add", `+${item.added}`));
      if (item.deleted) stat.appendChild(el("span", "stat-del", `−${item.deleted}`));
      row.appendChild(stat);
    }
    return row;
  }
}

/** 虚拟化提交历史列表：点选原地切 .is-active，翻页保留滚动位置。 */
export class HistoryListView {
  readonly rootEl = el("div", "git-vlist");
  private vlist: VirtualList<HistoryListEntry> | null = null;
  private selectedOid: string | null = null;
  private readonly onSelectCommit: (commit: WorkspaceCommit) => void;
  private readonly onLoadMore: () => void;

  constructor(onSelectCommit: (commit: WorkspaceCommit) => void, onLoadMore: () => void) {
    this.onSelectCommit = onSelectCommit;
    this.onLoadMore = onLoadMore;
  }

  update(opts: {
    isSubdir: boolean;
    commits: readonly WorkspaceCommit[];
    selectedOid: string | null;
    hasMore: boolean;
    loadingMore: boolean;
    error?: string;
    preserveScroll?: boolean;
  }): void {
    this.selectedOid = opts.selectedOid;
    if (opts.isSubdir) {
      this.disposeVList();
      this.rootEl.replaceChildren(buildStateView({
        iconName: "git-commit", tone: "warn", title: "子目录项目不展示整仓历史",
        desc: "当前项目不是 Git 仓库根目录，按安全边界仅展示目录内状态与 Diff。",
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
    entries.push({
      kind: "pager", hasMore: opts.hasMore, loading: opts.loadingMore,
      count: opts.commits.length, ...(opts.error ? { error: opts.error } : {}),
    });
    if (!this.vlist) {
      this.rootEl.replaceChildren();
      this.vlist = new VirtualList<HistoryListEntry>({
        container: this.rootEl,
        rowHeight: COMMIT_ROW_HEIGHT,
        overscan: 6,
        renderRow: (entry) => this.renderRow(entry),
        onClick: (entry) => {
          if (entry.kind === "commit") this.onSelectCommit(entry.commit);
        },
      });
    }
    this.vlist.setItems(entries, opts.preserveScroll ?? true);
  }

  setSelectedOid(oid: string | null): void {
    this.selectedOid = oid;
    this.vlist?.patchMounted((node, entry) => {
      if (entry.kind !== "commit") return;
      node.classList.toggle("is-active", oid === entry.commit.oid);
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
        pager.append(el("span", `pager-hint mono${entry.error ? " tone-danger" : ""}`, hint), moreBtn);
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
    main.append(
      el("span", "commit-subject", c.subject || "(无提交说明)"),
      (() => {
        const sub = el("span", "commit-sub");
        sub.append(el("span", "commit-oid mono", shortOid(c.oid)), el("span", "commit-author", c.author), el("span", "commit-time", formatRelativeTime(c.time)));
        return sub;
      })(),
    );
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

/** 分支、工作树与 Stash 只读列表。 */
export function renderRefsList(
  container: HTMLElement,
  opts: {
    isSubdir: boolean;
    refs: readonly WorkspaceRef[];
    worktrees: readonly WorkspaceWorktree[];
    stashes: readonly WorkspaceStash[];
    refsError?: string;
    wtError?: string;
    stashError?: string;
  },
): void {
  container.replaceChildren();
  if (opts.isSubdir) {
    container.appendChild(buildStateView({
      iconName: "git-branch", tone: "warn", title: "子目录项目不展示整仓分支",
      desc: "仅当项目根目录是 Git 工作树根目录时展示分支、工作树与 Stash。",
    }));
    return;
  }

  const { local: localRefs, remote: remoteRefs } = partitionRefs(opts.refs);
  const frag = document.createDocumentFragment();

  const localGroup = el("div", "ref-group");
  localGroup.appendChild(buildGroupHead("本地分支", localRefs.length, "git-branch"));
  if (opts.refsError) localGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.refsError}`));
  else if (localRefs.length === 0) localGroup.appendChild(el("div", "ref-empty", "无本地分支"));
  else for (const r of localRefs) {
    const row = el("div", `ref-row${r.current ? " is-current" : ""}`);
    row.appendChild(el("span", `ref-dot${r.current ? " is-on" : ""}`));
    const name = el("span", "ref-name mono", r.name);
    name.title = `${r.name} (${shortOid(r.oid)})`;
    row.appendChild(name);
    if (r.gone) row.appendChild(el("span", "ref-tag tone-danger", "上游已删"));
    else if (r.ahead || r.behind) row.appendChild(el("span", "ref-tag mono tone-warn", `↓${r.behind ?? 0} ↑${r.ahead ?? 0}`));
    else row.appendChild(el("span", "ref-oid mono", shortOid(r.oid)));
    localGroup.appendChild(row);
  }
  frag.appendChild(localGroup);

  const remoteGroup = el("div", "ref-group");
  remoteGroup.appendChild(buildGroupHead("远程分支", remoteRefs.length, "cloud"));
  if (opts.refsError) remoteGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.refsError}`));
  else if (remoteRefs.length === 0) remoteGroup.appendChild(el("div", "ref-empty", "无远程分支"));
  else for (const r of remoteRefs) {
    const row = el("div", "ref-row");
    const name = el("span", "ref-name mono", r.name);
    name.title = `${r.name} (${shortOid(r.oid)})`;
    row.append(name, el("span", "ref-oid mono", shortOid(r.oid)));
    remoteGroup.appendChild(row);
  }
  frag.appendChild(remoteGroup);

  const wtGroup = el("div", "ref-group");
  wtGroup.appendChild(buildGroupHead("工作树", opts.worktrees.length, "layers"));
  if (opts.wtError) wtGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.wtError}`));
  else if (opts.worktrees.length === 0) wtGroup.appendChild(el("div", "ref-empty", "无额外工作树"));
  else for (const wt of opts.worktrees) {
    const summary = formatWorktreeSummary(wt);
    const row = el("div", "ref-row is-multi");
    const top = el("div", "ref-row-top");
    top.appendChild(el("span", "ref-name mono", summary.title));
    if (summary.flags.length > 0) top.appendChild(el("span", "ref-tag tone-warn", summary.flags.join(" · ")));
    const sub = el("div", "ref-sub mono", wt.path);
    sub.title = wt.path;
    row.append(top, sub);
    wtGroup.appendChild(row);
  }
  frag.appendChild(wtGroup);

  const stashGroup = el("div", "ref-group");
  stashGroup.appendChild(buildGroupHead("暂存栈（Stash）", opts.stashes.length, "archive"));
  if (opts.stashError) stashGroup.appendChild(el("div", "ref-empty tone-danger", `读取失败：${opts.stashError}`));
  else if (opts.stashes.length === 0) stashGroup.appendChild(el("div", "ref-empty", "暂无 Stash 记录"));
  else for (const st of opts.stashes) {
    const row = el("div", "ref-row is-multi");
    const top = el("div", "ref-row-top");
    top.append(el("span", "ref-name mono", st.ref), el("span", "ref-oid", formatRelativeTime(st.time)));
    const sub = el("div", "ref-sub", st.subject);
    sub.title = st.subject;
    row.append(top, sub);
    stashGroup.appendChild(row);
  }
  frag.appendChild(stashGroup);

  container.appendChild(frag);
}
