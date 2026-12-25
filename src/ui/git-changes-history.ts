/**
 * 未提交改动虚拟列表组件（git.html 右栏「未提交的改动」选中态与子目录项目使用）：
 * - 分组头显示真实计数（formatCount），点文件经 ctx.open 在预览视图查看行内 Diff。
 */
import { baseName, formatCount, parentDir } from "../core/format.ts";
import type { ChangeItem, ClassifiedGitStatus } from "../core/git-status.ts";
import type { SelectedDiffTarget } from "../core/git-view.ts";
import { el } from "./icons.ts";
import { bindListKeys } from "./list-keys.ts";
import { buildStateView } from "./page-runtime.ts";
import { VirtualList } from "./virtual-list.ts";

export type ChangeListEntry =
  | { kind: "group"; section: ChangeItem["section"]; title: string; count: number }
  | { kind: "item"; item: ChangeItem };

const CHANGE_ROW_HEIGHT = 26;

export class ChangesListView {
  readonly rootEl = el("div", "changes-box");
  private readonly headEl = el("div", "commit-files-head");
  private readonly listEl = el("div", "git-vlist changes-vlist");
  private vlist: VirtualList<ChangeListEntry> | null = null;
  private selected: SelectedDiffTarget | null = null;
  private entries: ChangeListEntry[] = [];
  private readonly onSelect: (target: SelectedDiffTarget) => void;
  private readonly onScroll: (top: number) => void;
  private readonly unbindKeys: () => void;

  constructor(onSelect: (target: SelectedDiffTarget) => void, onScroll: (top: number) => void) {
    this.onSelect = onSelect;
    this.onScroll = onScroll;
    this.rootEl.append(this.headEl, this.listEl);
    this.listEl.addEventListener("scroll", () => this.onScroll(this.listEl.scrollTop), { passive: true });
    // ↑ ↓ 在改动的文件之间走（分组头跳过）；以前每一行都是 Tab 停靠点，也没有方向键
    this.unbindKeys = bindListKeys(this.listEl, {
      list: () => this.vlist,
      count: () => this.entries.length,
      rowAt: (i) => {
        const e = this.entries[i];
        return e ? { depth: 0, expandable: false, expanded: false, interactive: e.kind === "item" } : undefined;
      },
    });
  }

  get scrollTop(): number { return this.listEl.scrollTop; }
  setScrollTop(top: number): void { this.listEl.scrollTop = Math.max(0, top); }

  update(classified: ClassifiedGitStatus, selected: SelectedDiffTarget | null, preserveScroll = true): void {
    this.selected = selected;
    this.headEl.replaceChildren(
      el("span", "commit-files-title", `未提交的改动 · ${formatCount(classified.totalChanges)} 个文件`),
    );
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
    this.entries = entries;
    this.listEl.classList.toggle("is-empty", entries.length === 0);
    if (entries.length === 0) {
      this.disposeVList();
      this.listEl.replaceChildren(
        buildStateView({
          iconName: "git-diff",
          title: "工作区很干净",
          desc: "当前没有未提交的改动。",
        }),
      );
      return;
    }
    if (!this.vlist) {
      this.listEl.replaceChildren();
      this.vlist = new VirtualList<ChangeListEntry>({
        container: this.listEl,
        rowHeight: CHANGE_ROW_HEIGHT,
        overscan: 6,
        renderRow: (e) => this.renderRow(e),
        keyOf: (e) => (e.kind === "item" ? `${e.item.section}:${e.item.path}` : `group:${e.section}`),
        roving: true,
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

  dispose(): void { this.unbindKeys(); this.disposeVList(); }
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
