/**
 * 预览视图的行内 Diff 拉取与渲染器（原 git-detail.ts 中的 diff 核心迁移至此）。
 * 支持未跟踪文件、暂存/工作区补丁与合并冲突标记的统一虚拟列表渲染。
 */
import {
  buildConflictDiff, buildUntrackedDiff, parseUnifiedDiff, type DiffRow, type ParsedDiff,
} from "../core/diff.ts";
import type { SelectedDiffTarget } from "../core/git-view.ts";
import type { createWorkspace } from "../sdk/workspace.ts";
import { el } from "./icons.ts";

export const DIFF_ROW_HEIGHT = 22;

/** 共用 Diff 拉取与解析：自动处理未跟踪文件、普通/组合 diff 与冲突标记兜底。 */
export async function fetchTargetDiff(
  api: ReturnType<typeof createWorkspace>,
  projectId: string,
  target: SelectedDiffTarget,
  signal?: AbortSignal,
): Promise<{ parsed: ParsedDiff; truncated: boolean } | null> {
  if (target.section === "untracked") {
    // 和 git.diff 的上限一个口径：不为了显示「全部新增」把 8 MiB 的文件整个读回来
    const t = await api.workspace.read(projectId, target.path, { maxBytes: 1024 ** 2 });
    if (signal?.aborted) return null;
    return {
      parsed: t.binary
        ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] }
        : buildUntrackedDiff(t.text),
      truncated: !t.binary && t.truncated,
    };
  }
  const d = await api.git.diff(projectId, target.path, {
    staged: target.section === "staged",
    // 改名的文件连改名前的路径一起比，不然整个文件显示成新增
    ...(target.origPath ? { origPath: target.origPath } : {}),
  });
  if (signal?.aborted) return null;
  let parsed = parseUnifiedDiff(d.patch);
  let truncated = d.truncated;
  if (target.section === "unmerged" && parsed.empty) {
    const t = await api.workspace.read(projectId, target.path);
    if (signal?.aborted) return null;
    parsed = t.binary
      ? { binary: true, empty: false, additions: 0, deletions: 0, hunks: 0, rows: [] }
      : buildConflictDiff(t.text);
    truncated = !t.binary && t.truncated;
  }
  return { parsed, truncated };
}

/** 读取某次历史提交内单个文件的补丁。 */
export async function fetchCommitFileDiff(
  api: ReturnType<typeof createWorkspace>,
  projectId: string,
  path: string,
  commit: string,
  signal?: AbortSignal,
): Promise<{ parsed: ParsedDiff; truncated: boolean } | null> {
  const d = await api.git.diff(projectId, path, { commit });
  if (signal?.aborted) return null;
  return { parsed: parseUnifiedDiff(d.patch), truncated: d.truncated };
}

/** 单行 Diff DOM 渲染器（固定 22px 行高，词级高亮与双列行号）。 */
export function renderDiffRowEl(row: DiffRow): HTMLElement {
  const node = el("div", `diff-row is-${row.kind}`);
  if (row.kind === "hunk" || row.kind === "meta") {
    node.appendChild(el("span", "diff-hunk-text mono", row.text));
    return node;
  }
  const code = el("span", "diff-code mono");
  if (row.spans?.length) {
    for (const sp of row.spans) {
      code.appendChild(
        sp.changed
          ? el("span", row.kind === "del" ? "d-hi-del" : "d-hi-add", sp.text)
          : document.createTextNode(sp.text),
      );
    }
  } else {
    code.textContent = row.text || " ";
  }
  node.append(
    el("span", "diff-ln mono", row.oldLine !== null ? String(row.oldLine) : ""),
    el("span", "diff-ln mono", row.newLine !== null ? String(row.newLine) : ""),
    el("span", "diff-sign mono", row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "),
    code,
  );
  return node;
}
