/**
 * Git 分支树单行 DOM 渲染器（git-ref-tree.ts 使用）：
 * - 渲染 HEAD (当前分支)、分组头、目录、本地/远程分支（书签/星标/↙↗/多选/加载环）、工作树与 Stash 行。
 */
import { formatCount, formatRelativeTime, shortOid } from "../core/format.js";
import { el, icon } from "./icons.js";
const REF_INDENT_STEP = 12;
export function renderRefTreeRow(row, opts) {
    if (row.kind === "notice") {
        const n = el("div", `ref-row is-notice${row.tone ? ` tone-${row.tone}` : ""}`);
        n.style.paddingLeft = `${8 + row.depth * REF_INDENT_STEP}px`;
        n.appendChild(el("span", "ref-label", row.label));
        return n;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "treeitem");
    btn.setAttribute("aria-level", String(row.depth + 1));
    if (row.kind === "head") {
        btn.className = `ref-row is-head${row.viewing ? " is-viewing" : ""}`;
        if (row.viewing)
            btn.setAttribute("aria-current", "true");
        btn.title = row.currentBranch ? `HEAD → ${row.currentBranch}（点击回到当前分支历史）` : "HEAD (当前分支)";
        btn.append(icon("tag", "ic-xs ref-ic is-head-ic"), el("span", "ref-label", row.label), ...(row.currentBranch ? [el("span", "ref-sub-inline mono", row.currentBranch)] : []));
        if (row.busy)
            btn.appendChild(el("span", "ref-spinner"));
        return btn;
    }
    if (row.kind === "section") {
        btn.className = `ref-row is-section${row.expanded ? " is-open" : ""}`;
        btn.setAttribute("aria-expanded", String(row.expanded));
        const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
        chev.appendChild(icon("chevron-right", "ic-xs"));
        const secIcon = row.section === "local" ? "git-branch" : row.section === "remote" ? "cloud" : row.section === "worktrees" ? "layers" : "archive";
        const countText = row.matchedCount !== undefined ? formatCount(row.matchedCount, { total: row.count }) : formatCount(row.count);
        btn.append(chev, icon(secIcon, "ic-xs ref-ic"), el("span", "ref-sec-title", row.label), el("span", "ref-count mono", countText));
        return btn;
    }
    if (row.kind === "folder") {
        btn.className = [
            "ref-row is-folder",
            row.hasCurrent && !row.expanded ? "has-current" : "",
            row.hasViewing && !row.expanded ? "has-viewing" : "",
        ].filter(Boolean).join(" ");
        btn.setAttribute("aria-expanded", String(row.expanded));
        btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
        btn.title = `${row.fullPath}（共 ${row.leafCount} 个分支）`;
        const chev = el("span", `tree-chev${row.expanded ? " is-open" : ""}`);
        chev.appendChild(icon("chevron-right", "ic-xs"));
        btn.append(chev, icon(row.expanded ? "folder-open" : "folder", "ic-xs ref-ic is-dir"), el("span", "ref-label mono", row.label));
        if (!row.expanded)
            btn.appendChild(el("span", "ref-count mono", formatCount(row.leafCount)));
        return btn;
    }
    if (row.kind === "branch") {
        btn.className = [
            "ref-row is-branch",
            row.ref.current ? "is-current" : "",
            row.viewing ? "is-viewing" : "",
            row.selected ? (opts.multiMode ? "is-selected is-multi" : "is-selected") : "",
        ].filter(Boolean).join(" ");
        if (row.viewing)
            btn.setAttribute("aria-current", "true");
        if (row.selected)
            btn.setAttribute("aria-selected", "true");
        btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
        const baseTitle = `${row.fullName} (${shortOid(row.ref.oid)})${row.ref.upstream ? ` → ${row.ref.upstream}` : ""}`;
        btn.title = opts.canBrowseRefs ? `${baseTitle} · 点击看历史，右键可操作，⌘/Shift 多选` : baseTitle;
        const lead = row.ref.current
            ? icon("tag", "ic-xs ref-head-tag")
            : row.starred
                ? icon("star", "ic-xs ref-star-ic")
                : icon("git-branch", "ic-xs ref-branch-ic");
        btn.append(lead, el("span", "ref-label mono", row.label));
        if (row.busy)
            btn.appendChild(el("span", "ref-spinner"));
        else if (row.ref.gone) {
            // 只写「已删」容易读成这个分支被删了：删的是它跟踪的上游
            const gone = el("span", "ref-tag tone-danger", "上游已删");
            gone.title = `它跟踪的上游分支 ${row.ref.upstream ?? ""} 在远端已经没有了`;
            btn.appendChild(gone);
        }
        else if (row.abLabel) {
            const ab = el("span", "ref-ab mono");
            // 两个箭头光看不出哪个是落后哪个是领先：悬停和读屏说全
            const words = [row.behindCount > 0 ? `落后上游 ${row.behindCount} 个提交` : "", row.aheadCount > 0 ? `领先 ${row.aheadCount} 个` : ""].filter(Boolean).join("，");
            ab.title = words;
            ab.setAttribute("aria-label", words);
            if (row.behindCount > 0)
                ab.appendChild(el("span", "ab-behind", `↙${row.behindCount}`));
            if (row.aheadCount > 0)
                ab.appendChild(el("span", "ab-ahead", `↗${row.aheadCount}`));
            btn.appendChild(ab);
        }
        if (row.ref.current)
            btn.appendChild(el("span", "ref-tag tone-ok", "当前"));
        return btn;
    }
    if (row.kind === "worktree") {
        btn.className = `ref-row is-worktree${row.worktree.current ? " is-current" : ""}${row.viewing ? " is-viewing" : ""}`;
        if (row.viewing)
            btn.setAttribute("aria-current", "true");
        btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
        btn.title = `${row.label} · ${row.subLabel}`;
        btn.append(el("span", `ref-dot${row.worktree.current ? " is-checked-out" : ""}`), el("span", "ref-label mono", row.label), el("span", "ref-sub-inline mono", row.subLabel));
        if (row.worktree.current)
            btn.appendChild(el("span", "ref-tag tone-ok", "当前"));
        else if (row.flags.length)
            btn.appendChild(el("span", "ref-tag tone-warn", row.flags[0]));
        return btn;
    }
    btn.className = `ref-row is-stash${row.viewing ? " is-viewing" : ""}`;
    if (row.viewing)
        btn.setAttribute("aria-current", "true");
    btn.style.paddingLeft = `${6 + row.depth * REF_INDENT_STEP}px`;
    btn.title = `${row.label} · ${row.subLabel}`;
    btn.append(el("span", "ref-stash-id mono", row.label), el("span", "ref-label", row.subLabel), el("span", "ref-sub-inline", formatRelativeTime(row.stash.time)));
    return btn;
}
