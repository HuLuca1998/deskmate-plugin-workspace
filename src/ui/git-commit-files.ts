/**
 * 提交 / Stash 变更文件虚拟列表组件（git.html 右栏详情检查器使用）：
 * - 支持路径中间截断、改名「旧 → 新」、二进制标注、增删行数与总计（formatCount）；
 * - 使用 VirtualList 固定 26px 行高，200+ 变更文件仍保持低 DOM 开销；
 * - 宿主不到 1.10 时保持「还看不到」诚实提示，不触发 1.10 接口。
 */
import { summarizeCommitFiles, type CommitKind } from "../core/branch-history.ts";
import { formatCount, formatRenamePaths, splitPathForMiddleEllipsis } from "../core/format.ts";
import type { WorkspaceNumstat } from "../sdk/deskmate.ts";
import { el, iconButton } from "./icons.ts";
import { VirtualList } from "./virtual-list.ts";

export const COMMIT_FILE_ROW_HEIGHT = 26;

export type CommitFilesState =
  | { status: "unsupported" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; files: readonly WorkspaceNumstat[] };

export interface CommitFilesCallbacks {
  onOpenFile: (file: WorkspaceNumstat) => void;
  onRetry: () => void;
}

export class CommitFilesView {
  readonly rootEl = el("div", "commit-files-box");
  private readonly headEl = el("div", "commit-files-head");
  private readonly listWrapEl = el("div", "commit-files-list");
  private vlist: VirtualList<WorkspaceNumstat> | null = null;
  private files: readonly WorkspaceNumstat[] = [];
  private activePath: string | null = null;
  private readonly callbacks: CommitFilesCallbacks;

  constructor(callbacks: CommitFilesCallbacks) {
    this.callbacks = callbacks;
    this.rootEl.append(this.headEl, this.listWrapEl);
  }

  getMetrics(): { totalFiles: number; mountedFiles: number } {
    return { totalFiles: this.files.length, mountedFiles: this.vlist?.mountedRowCount() ?? 0 };
  }

  setActivePath(path: string | null): void {
    this.activePath = path;
    this.vlist?.patchMounted((node, item) => {
      node.classList.toggle("is-active", item.path === path);
    });
  }

  render(opts: {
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
      this.rootEl.classList.remove("has-vlist");
      this.headEl.replaceChildren(
        el("span", "commit-files-title", "变更文件"),
        el("span", "commit-files-note", "还看不到"),
      );
      this.listWrapEl.replaceChildren(
        el(
          "p",
          "commit-files-desc",
          "这一版还列不出这次提交改了哪些文件，后面的版本会补上，并且点一下就能在预览里看。",
        ),
      );
      return;
    }

    if (state.status === "loading") {
      this.disposeVList();
      this.files = [];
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
      this.rootEl.classList.remove("has-vlist");
      const retryBtn = iconButton("refresh", "重试读取变更文件", () => this.callbacks.onRetry(), "cfile-retry-btn");
      this.headEl.replaceChildren(
        el("span", "commit-files-title", "变更文件"),
        retryBtn,
      );
      this.listWrapEl.replaceChildren(el("p", "commit-files-desc tone-danger", state.message));
      return;
    }

    const files = state.files;
    this.files = files;
    const summary = summarizeCommitFiles(files);

    // 头部：变更文件 + 数量胶囊 + 特殊提交口径说明 + 总增删
    const leftGroup = el("span", "commit-files-head-left");
    leftGroup.append(
      el("span", "commit-files-title", "变更文件"),
      el("span", "commit-files-count mono", formatCount(summary.fileCount)),
    );
    if (commitKind === "merge") {
      const note = el("span", "commit-files-note", "按主线对比");
      note.title = "合并提交按首个父提交（主线）对比净改动";
      leftGroup.appendChild(note);
    } else if (commitKind === "initial" && summary.fileCount > 0) {
      const note = el("span", "commit-files-note", "全部新增");
      note.title = "初始提交包含仓库首次引入的全部文件";
      leftGroup.appendChild(note);
    }

    const rightGroup = el("span", "commit-files-totals mono");
    if (summary.totalAdded > 0) rightGroup.appendChild(el("span", "stat-add", `+${summary.totalAdded}`));
    if (summary.totalDeleted > 0) rightGroup.appendChild(el("span", "stat-del", `−${summary.totalDeleted}`));
    if (summary.totalAdded === 0 && summary.totalDeleted === 0 && summary.binaryCount > 0) {
      rightGroup.appendChild(el("span", "cfile-bin-note", `${formatCount(summary.binaryCount)} 个二进制`));
    }
    this.headEl.replaceChildren(leftGroup, rightGroup);

    if (files.length === 0) {
      this.disposeVList();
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
    if (!this.vlist) {
      this.listWrapEl.replaceChildren();
      this.vlist = new VirtualList<WorkspaceNumstat>({
        container: this.listWrapEl,
        rowHeight: COMMIT_FILE_ROW_HEIGHT,
        overscan: 6,
        renderRow: (file) => this.renderFileRow(file),
        onClick: (file) => this.callbacks.onOpenFile(file),
      });
    }
    this.vlist.setItems(files, opts.preserveScroll ?? false);
  }

  dispose(): void {
    this.disposeVList();
  }

  private disposeVList(): void {
    this.vlist?.dispose();
    this.vlist = null;
  }

  private renderFileRow(file: WorkspaceNumstat): HTMLElement {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `cfile-row${this.activePath === file.path ? " is-active" : ""}`;

    if (file.origPath) {
      const ren = formatRenamePaths(file.origPath, file.path);
      row.title = `${ren.full}（点击在预览视图看此提交改动）`;
      const pathEl = el("span", "cfile-path is-rename mono");
      if (ren.prefix) {
        pathEl.append(
          el("span", "cfile-head cfile-dir-prefix", ren.prefix),
          el("span", "cfile-ren-sep", "/"),
        );
      }
      pathEl.append(
        el("span", "cfile-ren-old", ren.oldPart),
        el("span", "cfile-ren-arrow", "→"),
        el("span", "cfile-ren-new", ren.newPart),
      );
      row.appendChild(pathEl);
    } else {
      row.title = `${file.path}（点击在预览视图看此提交改动）`;
      const { head, tail } = splitPathForMiddleEllipsis(file.path);
      const pathEl = el("span", "cfile-path mono");
      pathEl.appendChild(el("span", "cfile-head", head));
      if (tail) pathEl.appendChild(el("span", "cfile-tail", tail));
      row.appendChild(pathEl);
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
    row.appendChild(statEl);
    return row;
  }
}
