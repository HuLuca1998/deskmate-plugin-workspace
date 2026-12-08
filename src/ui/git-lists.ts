import { baseName, formatRelativeTime, parentDir, shortOid } from "../core/format.ts";
import type { BranchSummary, ChangeItem, ClassifiedGitStatus } from "../core/git-status.ts";
import {
  formatWorktreeSummary,
  partitionRefs,
  type SelectedDiffTarget,
} from "../core/git-view.ts";
import type {
  WorkspaceCommit,
  WorkspaceRef,
  WorkspaceRepo,
  WorkspaceStash,
  WorkspaceWorktree,
} from "../sdk/deskmate.ts";
import { el, icon, iconButton } from "./icons.ts";
import { buildStateView } from "./project-bar.ts";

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

/** 左栏「改动」页签：冲突 / 暂存 / 未暂存 / 未跟踪分组列表。 */
export function renderChangesList(
  container: HTMLElement,
  classified: ClassifiedGitStatus,
  selectedDiff: SelectedDiffTarget | null,
  onSelect: (target: SelectedDiffTarget) => void,
): void {
  container.replaceChildren();
  const sections: { id: ChangeItem["section"]; title: string; items: ChangeItem[] }[] = [
    { id: "unmerged", title: "冲突", items: classified.unmerged },
    { id: "staged", title: "暂存的改动", items: classified.staged },
    { id: "unstaged", title: "未暂存的改动", items: classified.unstaged },
    { id: "untracked", title: "未跟踪的文件", items: classified.untracked },
  ];

  const nonEmpty = sections.filter((s) => s.items.length > 0);
  if (nonEmpty.length === 0) {
    container.appendChild(
      buildStateView({
        iconName: "git-branch",
        title: "工作区很干净",
        desc: "当前没有未提交的改动或未跟踪文件。",
      }),
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const sec of nonEmpty) {
    const group = el("div", `change-group group-${sec.id}`);
    const head = el("div", "group-head");
    head.append(
      el("span", "group-title", sec.title),
      el("span", "group-count mono", String(sec.items.length)),
    );
    group.appendChild(head);

    for (const item of sec.items) {
      const active =
        selectedDiff?.path === item.path && selectedDiff?.section === item.section;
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

      row.addEventListener("click", () => {
        onSelect({
          path: item.path,
          section: item.section,
          ...(item.origPath ? { origPath: item.origPath } : {}),
        });
      });
      group.appendChild(row);
    }
    frag.appendChild(group);
  }
  container.appendChild(frag);
}

/** 左栏「历史」页签：提交记录列表与分页加载更多按钮。 */
export function renderHistoryList(
  container: HTMLElement,
  opts: {
    isSubdir: boolean;
    commits: readonly WorkspaceCommit[];
    selectedOid: string | null;
    hasMore: boolean;
    loadingMore: boolean;
    onSelectCommit: (commit: WorkspaceCommit) => void;
    onLoadMore: () => void;
  },
): void {
  container.replaceChildren();
  if (opts.isSubdir) {
    container.appendChild(
      buildStateView({
        iconName: "git-commit",
        tone: "warn",
        title: "子目录项目不展示整仓历史",
        desc: "当前项目不是 Git 仓库根目录，按安全边界仅展示目录内状态与 Diff。",
      }),
    );
    return;
  }
  if (opts.commits.length === 0) {
    container.appendChild(
      buildStateView({
        iconName: "git-commit",
        title: "暂无提交历史",
        desc: "当前分支还没有任何提交记录。",
      }),
    );
    return;
  }

  const list = el("div", "commit-list");
  for (const c of opts.commits) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `commit-row${opts.selectedOid === c.oid ? " is-active" : ""}`;
    row.title = `${c.oid}\n${c.subject}`;

    const dotWrap = el("span", "commit-dot-col");
    dotWrap.appendChild(
      c.parents.length > 1
        ? icon("git-merge", "ic-xs commit-merge-ic")
        : el("span", "commit-dot"),
    );

    const main = el("span", "commit-main");
    const topLine = el("span", "commit-subject", c.subject || "(无提交说明)");
    const subLine = el("span", "commit-sub");
    subLine.append(
      el("span", "commit-oid mono", shortOid(c.oid)),
      el("span", "commit-author", c.author),
      el("span", "commit-time", formatRelativeTime(c.time)),
    );
    main.append(topLine, subLine);

    row.append(dotWrap, main);
    row.addEventListener("click", () => opts.onSelectCommit(c));
    list.appendChild(row);
  }

  const pager = el("div", "history-pager");
  if (opts.hasMore) {
    const moreBtn = iconButton("more-down", "加载更多提交历史", () => {
      if (!opts.loadingMore) opts.onLoadMore();
    }, "pager-ibtn");
    moreBtn.disabled = opts.loadingMore;
    const label = el(
      "span",
      "pager-hint mono",
      opts.loadingMore ? "正在加载…" : `已加载 ${opts.commits.length} 条`,
    );
    pager.append(label, moreBtn);
  } else {
    pager.appendChild(el("span", "pager-hint mono", `已显示全部 ${opts.commits.length} 条提交`));
  }

  container.append(list, pager);
}

function buildGroupHead(
  title: string,
  count: number,
  ic: Parameters<typeof icon>[0],
): HTMLElement {
  const head = el("div", "group-head");
  const left = el("span", "group-title-with-ic");
  left.append(icon(ic, "ic-xs"), el("span", "", title));
  head.append(left, el("span", "group-count mono", String(count)));
  return head;
}

/** 左栏「分支」页签：本地分支、远程分支、工作树与 Stash 只读列表。 */
export function renderRefsList(
  container: HTMLElement,
  opts: {
    isSubdir: boolean;
    refs: readonly WorkspaceRef[];
    worktrees: readonly WorkspaceWorktree[];
    stashes: readonly WorkspaceStash[];
  },
): void {
  container.replaceChildren();
  if (opts.isSubdir) {
    container.appendChild(
      buildStateView({
        iconName: "git-branch",
        tone: "warn",
        title: "子目录项目不展示整仓分支",
        desc: "仅当项目根目录是 Git 工作树根目录时展示分支、工作树与 Stash。",
      }),
    );
    return;
  }

  const { local: localRefs, remote: remoteRefs } = partitionRefs(opts.refs);
  const frag = document.createDocumentFragment();

  const localGroup = el("div", "ref-group");
  localGroup.appendChild(buildGroupHead("本地分支", localRefs.length, "git-branch"));
  if (localRefs.length === 0) {
    localGroup.appendChild(el("div", "ref-empty", "无本地分支"));
  } else {
    for (const r of localRefs) {
      const row = el("div", `ref-row${r.current ? " is-current" : ""}`);
      row.appendChild(el("span", `ref-dot${r.current ? " is-on" : ""}`));
      const name = el("span", "ref-name mono", r.name);
      name.title = `${r.name} (${shortOid(r.oid)})`;
      row.appendChild(name);

      if (r.gone) {
        row.appendChild(el("span", "ref-tag tone-danger", "上游已删"));
      } else if (r.ahead || r.behind) {
        row.appendChild(
          el("span", "ref-tag mono tone-warn", `↓${r.behind ?? 0} ↑${r.ahead ?? 0}`),
        );
      } else {
        row.appendChild(el("span", "ref-oid mono", shortOid(r.oid)));
      }
      localGroup.appendChild(row);
    }
  }
  frag.appendChild(localGroup);

  const remoteGroup = el("div", "ref-group");
  remoteGroup.appendChild(buildGroupHead("远程分支", remoteRefs.length, "cloud"));
  if (remoteRefs.length === 0) {
    remoteGroup.appendChild(el("div", "ref-empty", "无远程分支"));
  } else {
    for (const r of remoteRefs) {
      const row = el("div", "ref-row");
      const name = el("span", "ref-name mono", r.name);
      name.title = `${r.name} (${shortOid(r.oid)})`;
      row.append(name, el("span", "ref-oid mono", shortOid(r.oid)));
      remoteGroup.appendChild(row);
    }
  }
  frag.appendChild(remoteGroup);

  const wtGroup = el("div", "ref-group");
  wtGroup.appendChild(buildGroupHead("工作树", opts.worktrees.length, "layers"));
  if (opts.worktrees.length === 0) {
    wtGroup.appendChild(el("div", "ref-empty", "无额外工作树"));
  } else {
    for (const wt of opts.worktrees) {
      const summary = formatWorktreeSummary(wt);
      const row = el("div", "ref-row is-multi");
      const top = el("div", "ref-row-top");
      top.appendChild(el("span", "ref-name mono", summary.title));
      if (summary.flags.length > 0) {
        top.appendChild(el("span", "ref-tag tone-warn", summary.flags.join(" · ")));
      }
      const sub = el("div", "ref-sub mono", wt.path);
      sub.title = wt.path;
      row.append(top, sub);
      wtGroup.appendChild(row);
    }
  }
  frag.appendChild(wtGroup);

  const stashGroup = el("div", "ref-group");
  stashGroup.appendChild(buildGroupHead("暂存栈（Stash）", opts.stashes.length, "archive"));
  if (opts.stashes.length === 0) {
    stashGroup.appendChild(el("div", "ref-empty", "暂无 Stash 记录"));
  } else {
    for (const st of opts.stashes) {
      const row = el("div", "ref-row is-multi");
      const top = el("div", "ref-row-top");
      top.append(
        el("span", "ref-name mono", st.ref),
        el("span", "ref-oid", formatRelativeTime(st.time)),
      );
      const sub = el("div", "ref-sub", st.subject);
      sub.title = st.subject;
      row.append(top, sub);
      stashGroup.appendChild(row);
    }
  }
  frag.appendChild(stashGroup);

  container.appendChild(frag);
}
