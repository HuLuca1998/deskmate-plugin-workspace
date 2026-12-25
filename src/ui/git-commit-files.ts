/**
 * GoLand 风格右上变更文件目录树（git.html 右栏上部使用）：
 * - 基于 commit-file-tree.ts（复用 tree.ts 路径树与单孩子合并）按目录成树，根头写「N 个文件」，目录写「M 个文件」；
 * - 文件带类型图标（复用 files-state.ts classifyTreeItemIcon）、改名「旧 → 新」、二进制标签与增删行数；
 * - 右上角支持全部展开 / 全部折叠，24px 固定行高虚拟滚动承载 200+ 文件；
 * - 多选提交时诚实展示「已选中 N 个提交」说明列表。
 */
import { summarizeCommitFiles, type CommitKind } from "../core/branch-history.ts";
import {
  defaultExpandedCommitDirs, flattenCommitFileTree, planFilesRender, toggleCommitDirNode, type CommitFileTreeRow,
} from "../core/commit-file-tree.ts";
import { classifyTreeItemIcon } from "../core/files-state.ts";
import { formatCount, shortOid, splitFileNameForEllipsis } from "../core/format.ts";
import { formatCommitTimestamp } from "../core/git-layout.ts";
import type { WorkspaceCommit, WorkspaceNumstat } from "../sdk/deskmate.ts";
import { el, icon, iconButton } from "./icons.ts";
import { bindListKeys } from "./list-keys.ts";
import { VirtualList } from "./virtual-list.ts";

const COMMIT_FILE_ROW_HEIGHT = 24;
const FILE_INDENT_STEP = 12;

export type CommitFilesState =
  | { status: "unsupported" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; files: readonly WorkspaceNumstat[] };

interface CommitFilesCallbacks {
  onOpenFile: (file: WorkspaceNumstat) => void;
  onRetry: () => void;
}

export class CommitFilesView {
  readonly rootEl = el("div", "commit-files-box");
  private readonly headEl = el("div", "commit-files-head");
  private readonly listWrapEl = el("div", "commit-files-list");
  private vlist: VirtualList<CommitFileTreeRow> | null = null;
  private files: readonly WorkspaceNumstat[] = [];
  private rows: CommitFileTreeRow[] = [];
  private allDirIds: string[] = [];
  private expanded = new Set<string>();
  private expandedKey = "";
  private activePath: string | null = null;
  private readonly callbacks: CommitFilesCallbacks;

  private readonly unbindKeys: () => void;

  constructor(callbacks: CommitFilesCallbacks) {
    this.callbacks = callbacks;
    this.rootEl.append(this.headEl, this.listWrapEl);
    // ↑ ↓ 在行之间走，→ ← 展开收起目录（以前每一行都是 Tab 停靠点，也没有方向键）
    this.unbindKeys = bindListKeys(this.listWrapEl, {
      list: () => this.vlist,
      count: () => this.rows.length,
      rowAt: (i) => {
        const r = this.rows[i];
        return r ? { depth: r.depth, expandable: r.kind === "dir", expanded: r.kind === "dir" && r.expanded, interactive: true } : undefined;
      },
      onToggle: (i) => this.toggleDirAt(i),
    });
  }

  private toggleDirAt(index: number): void {
    const row = this.rows[index];
    if (row?.kind !== "dir") return;
    toggleCommitDirNode(this.expanded, row);
    this.rebuildTree(true);
  }

  /** 没有文件可列时（找不到那次提交之类）：把上一次的文件树撤掉，换成一句话 */
  renderBlank(text: string): void {
    this.disposeVList();
    this.files = [];
    this.rows = [];
    this.expandedKey = "";
    this.rootEl.classList.remove("has-vlist");
    this.headEl.replaceChildren(el("span", "commit-files-title", "变更文件"));
    this.listWrapEl.replaceChildren(el("p", "commit-files-desc", text));
  }

  getMetrics(): { totalFiles: number; mountedFiles: number } {
    return { totalFiles: this.files.length, mountedFiles: this.vlist?.mountedRowCount() ?? 0 };
  }

  setActivePath(path: string | null): void {
    this.activePath = path;
    this.vlist?.patchMounted((node, row) => {
      if (row.kind === "file") node.classList.toggle("is-active", row.file.path === path);
    });
  }

  /** 多选提交时诚实展示所选提交清单（不假装能合并变更文件）。 */
  renderMultiCommits(commits: readonly WorkspaceCommit[]): void {
    this.disposeVList();
    this.files = [];
    this.rows = [];
    this.rootEl.classList.remove("has-vlist");
    this.headEl.replaceChildren(
      el("span", "commit-files-title", `已选中 ${formatCount(commits.length)} 个提交`),
      el("span", "commit-files-note", "按 Esc 取消多选"),
    );
    const list = el("div", "multi-commit-list");
    for (const c of commits.slice(0, 100)) {
      const item = el("div", "multi-commit-row");
      item.title = `${c.oid}\n${c.subject}`;
      item.append(
        el("span", "multi-commit-oid mono", shortOid(c.oid)),
        el("span", "multi-commit-subj", c.subject || "(无提交说明)"),
        el("span", "multi-commit-time mono", formatCommitTimestamp(c.time)),
      );
      list.appendChild(item);
    }
    if (commits.length > 100) {
      list.appendChild(el("div", "commit-files-desc", `其余 ${formatCount(commits.length - 100)} 个提交已省略…`));
    }
    this.listWrapEl.replaceChildren(list);
  }

  render(opts: {
    ownerKey: string;
    state: CommitFilesState;
    commitKind: CommitKind | "stash";
    activePath?: string | null;
    preserveScroll?: boolean;
  }): void {
    this.activePath = opts.activePath ?? null;
    const { state, commitKind } = opts;

    if (state.status === "unsupported") {
      this.disposeVList();
      this.files = [];
      this.rows = [];
      this.rootEl.classList.remove("has-vlist");
      this.headEl.replaceChildren(el("span", "commit-files-title", "变更文件"));
      this.listWrapEl.replaceChildren(el("p", "commit-files-desc", "没有读到这次提交改了哪些文件。"));
      return;
    }

    if (state.status === "loading") {
      this.disposeVList();
      this.files = [];
      this.rows = [];
      this.rootEl.classList.remove("has-vlist");
      this.headEl.replaceChildren(
        el("span", "commit-files-title", "变更文件"),
        el("span", "commit-files-note", "读取中…"),
      );
      this.listWrapEl.replaceChildren(el("p", "commit-files-desc", "正在读取变更文件列表…"));
      return;
    }

    if (state.status === "error") {
      this.disposeVList();
      this.files = [];
      this.rows = [];
      this.rootEl.classList.remove("has-vlist");
      const retryBtn = iconButton("refresh", "重试读取变更文件", () => this.callbacks.onRetry(), "cfile-tool-btn");
      this.headEl.replaceChildren(el("span", "commit-files-title", "变更文件"), retryBtn);
      this.listWrapEl.replaceChildren(el("p", "commit-files-desc tone-danger", state.message));
      return;
    }

    const files = state.files;
    const plan = planFilesRender({ owner: this.expandedKey, files: this.files, hasList: this.vlist !== null }, { owner: opts.ownerKey, files });
    // 还是那次提交、那份文件列表：只更新哪个文件亮着，别的不动（滚动位置、展开状态都在）
    if (plan === "keep") { this.setActivePath(this.activePath); return; }
    this.files = files;
    if (plan === "reset") {
      this.expandedKey = opts.ownerKey;
      this.expanded = defaultExpandedCommitDirs(files);
    }
    const summary = summarizeCommitFiles(files);

    const leftGroup = el("span", "commit-files-head-left");
    leftGroup.appendChild(el("span", "commit-files-title", `${formatCount(summary.fileCount)} 个文件`));
    if (commitKind === "merge") {
      const note = el("span", "commit-files-note", "按主线对比");
      note.title = "合并提交按首个父提交（主线）对比净改动";
      leftGroup.appendChild(note);
    } else if (commitKind === "initial" && summary.fileCount > 0) {
      leftGroup.appendChild(el("span", "commit-files-note", "全部新增"));
    }

    const rightGroup = el("span", "commit-files-head-right");
    const totals = el("span", "commit-files-totals mono");
    if (summary.totalAdded > 0) totals.appendChild(el("span", "stat-add", `+${summary.totalAdded}`));
    if (summary.totalDeleted > 0) totals.appendChild(el("span", "stat-del", `−${summary.totalDeleted}`));
    if (summary.totalAdded === 0 && summary.totalDeleted === 0 && summary.binaryCount > 0) {
      totals.appendChild(el("span", "cfile-bin-note", `${formatCount(summary.binaryCount)} 个二进制`));
    }
    rightGroup.appendChild(totals);

    if (files.length > 0) {
      rightGroup.append(
        iconButton("expand-all", "展开全部目录", () => this.expandAllDirs(), "cfile-tool-btn"),
        iconButton("collapse-all", "折叠全部目录", () => this.collapseAllDirs(), "cfile-tool-btn"),
      );
    }
    this.headEl.replaceChildren(leftGroup, rightGroup);

    if (files.length === 0) {
      this.disposeVList();
      this.rows = [];
      this.rootEl.classList.remove("has-vlist");
      const emptyText =
        commitKind === "merge"
          ? "本次合并相对首个父提交没有文件改动。"
          : commitKind === "stash"
            ? "这条 Stash 记录没有文件改动。"
            : "这次提交没有改动任何文件（空提交）。";
      this.listWrapEl.replaceChildren(el("p", "commit-files-desc", emptyText));
      return;
    }

    this.rootEl.classList.add("has-vlist");
    this.rebuildTree(opts.preserveScroll ?? plan === "keep-scroll");
  }

  expandAllDirs(): void {
    if (this.allDirIds.length === 0) return;
    this.expanded = new Set(this.allDirIds);
    this.rebuildTree(true);
  }

  collapseAllDirs(): void {
    if (this.expanded.size === 0) return;
    this.expanded.clear();
    this.rebuildTree(false);
  }

  dispose(): void { this.unbindKeys(); this.disposeVList(); }
  private disposeVList(): void { this.vlist?.dispose(); this.vlist = null; }

  private rebuildTree(preserveScroll: boolean): void {
    const flat = flattenCommitFileTree(this.files, this.expanded);
    this.rows = flat.rows;
    this.allDirIds = flat.allDirIds;
    if (!this.vlist) {
      this.listWrapEl.replaceChildren();
      this.vlist = new VirtualList<CommitFileTreeRow>({
        container: this.listWrapEl,
        rowHeight: COMMIT_FILE_ROW_HEIGHT,
        overscan: 6,
        renderRow: (row) => this.renderRow(row),
        keyOf: (row) => `${row.kind}:${row.id}`,
        roving: true,
        onClick: (row) => {
          if (row.kind === "dir") {
            toggleCommitDirNode(this.expanded, row);
            this.rebuildTree(true);
          } else {
            this.callbacks.onOpenFile(row.file);
          }
        },
      });
    }
    this.vlist.setItems(this.rows, preserveScroll);
  }

  private renderRow(row: CommitFileTreeRow): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";

    if (row.kind === "dir") {
      btn.className = "cfile-row is-dir";
      btn.setAttribute("aria-expanded", String(row.expanded));
      btn.style.paddingLeft = `${6 + row.depth * FILE_INDENT_STEP}px`;
      btn.title = `${row.fullPath}（${row.fileCount} 个文件）`;
      const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
      chev.appendChild(icon("chevron-right", "ic-xs"));
      btn.append(
        chev,
        icon(row.expanded ? "folder-open" : "folder", "ic-xs ref-ic is-dir"),
        el("span", "cfile-dir-name mono", row.label),
        el("span", "cfile-dir-count", `${formatCount(row.fileCount)} 个文件`),
      );
      return btn;
    }

    const file = row.file;
    btn.className = `cfile-row is-file${this.activePath === file.path ? " is-active" : ""}`;
    btn.style.paddingLeft = `${18 + row.depth * FILE_INDENT_STEP}px`;
    const iconKind = classifyTreeItemIcon({ kind: "file", expanded: false, path: file.path });
    const fileIc = iconKind === "file-image" ? "file-image" : iconKind === "file-code" ? "file-code" : "file";
    btn.appendChild(icon(fileIc, "ic-xs cfile-ic"));

    if (file.origPath && row.origName) {
      btn.title = `${file.origPath} → ${file.path}（点击在预览视图看此提交改动）`;
      const pathEl = el("span", "cfile-path is-rename mono");
      pathEl.append(
        el("span", "cfile-ren-old", row.origName),
        el("span", "cfile-ren-arrow", "→"),
        el("span", "cfile-ren-new", row.name),
      );
      btn.appendChild(pathEl);
    } else {
      btn.title = `${file.path}（点击在预览视图看此提交改动）`;
      const { head, tail } = splitFileNameForEllipsis(row.name);
      const pathEl = el("span", "cfile-path mono");
      pathEl.appendChild(el("span", "cfile-head", head));
      if (tail) pathEl.appendChild(el("span", "cfile-tail", tail));
      btn.appendChild(pathEl);
    }

    const statEl = el("span", "cfile-stat mono");
    if (file.added === null && file.deleted === null) {
      statEl.appendChild(el("span", "cfile-bin", "二进制"));
    } else if (!file.added && !file.deleted) {
      statEl.appendChild(el("span", "cfile-zero", file.origPath ? "改名" : "0"));
    } else {
      if (file.added) statEl.appendChild(el("span", "stat-add", `+${file.added}`));
      if (file.deleted) statEl.appendChild(el("span", "stat-del", `−${file.deleted}`));
    }
    btn.appendChild(statEl);
    return btn;
  }
}
