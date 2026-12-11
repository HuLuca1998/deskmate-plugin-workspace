import { collectCommitFileDirIds, defaultExpandedCommitDirs, flattenCommitFileTree, toggleCommitDirNode } from "../core/commit-file-tree.js";
import { formatRelativeTime, shortOid } from "../core/format.js";
import { PUSH_TIMEOUT_MS } from "../sdk/deskmate.js";
import { el, icon, iconButton } from "./icons.js";
function button(label, click, className = "") {
    const node = el("button", `push-button ${className}`, label);
    node.type = "button";
    node.addEventListener("click", click);
    return node;
}
function commitList(preview) {
    const section = el("section", "push-column");
    section.append(el("h3", "push-column-title", `待推送提交 · ${preview.aheadTotal} 个提交`));
    const list = el("ul", "push-scroll");
    for (const commit of preview.ahead) {
        const row = el("li", "push-commit");
        const subject = el("div", "push-ellipsis", commit.subject);
        subject.title = commit.subject;
        row.append(subject, el("div", "muted push-ellipsis", `${commit.author} · ${formatRelativeTime(commit.time)} · ${shortOid(commit.oid)}`));
        list.append(row);
    }
    if (!preview.ahead.length)
        list.append(el("li", "push-commit muted", "没有要推送的提交"));
    if (preview.aheadTotal > preview.ahead.length)
        list.append(el("li", "push-commit muted", `另有 ${preview.aheadTotal - preview.ahead.length} 个提交未列出`));
    section.append(list);
    return section;
}
function fileTree(preview) {
    const section = el("section", "push-column");
    const header = el("h3", "push-column-title", `改动文件 · ${preview.filesTotal} 个文件`);
    const list = el("div", "push-scroll");
    let expanded = defaultExpandedCommitDirs(preview.files);
    const render = (focusId) => {
        const { rows } = flattenCommitFileTree(preview.files, expanded);
        const fragment = document.createDocumentFragment();
        let focus;
        for (const entry of rows) {
            const row = el("div", "push-file");
            row.style.paddingInlineStart = `${Math.min(entry.depth, 16) * 12 + 8}px`;
            if (entry.kind === "dir") {
                const toggle = button("", () => { toggleCommitDirNode(expanded, entry); render(entry.id); }, "push-dir");
                toggle.setAttribute("aria-expanded", String(entry.expanded));
                toggle.title = entry.fullPath;
                toggle.append(icon(entry.expanded ? "chevron-down" : "chevron-right"), icon("folder"), el("span", "push-ellipsis", entry.label), el("span", "muted", String(entry.fileCount)));
                row.append(toggle);
                if (focusId === entry.id)
                    focus = toggle;
            }
            else {
                const name = entry.origName ? `${entry.origName} → ${entry.name}` : entry.name;
                row.title = entry.file.path;
                row.append(icon("file"), el("span", "push-ellipsis", name));
                if (entry.file.added === null || entry.file.deleted === null)
                    row.append(el("span", "muted", "二进制"));
                else
                    row.append(el("span", "push-add mono", `+${entry.file.added}`), el("span", "push-del mono", `−${entry.file.deleted}`));
            }
            fragment.append(row);
        }
        if (!preview.files.length)
            fragment.append(el("p", "push-commit muted", "没有改动文件"));
        if (preview.filesTotal > preview.files.length)
            fragment.append(el("p", "push-commit muted", `另有 ${preview.filesTotal - preview.files.length} 个文件未列出`));
        list.replaceChildren(fragment);
        focus?.focus({ preventScroll: true });
    };
    const { allDirIds } = collectCommitFileDirIds(preview.files);
    if (allDirIds.length) {
        header.append(iconButton("expand-all", "展开全部目录", () => { expanded = new Set(allDirIds); render(); }), iconButton("collapse-all", "折叠全部目录", () => { expanded.clear(); render(); }));
    }
    section.append(header, list);
    render();
    return section;
}
export function confirmPush(preview, signal) {
    if (signal.aborted)
        return Promise.resolve("cancel");
    return new Promise((resolve, reject) => {
        const dialog = el("dialog", "push-dialog");
        const title = el("h2", "", `推送 · ${preview.project.name}`);
        title.id = "push-dialog-title";
        dialog.setAttribute("aria-labelledby", title.id);
        const target = `${preview.remote} : ${preview.remoteBranch}`;
        const route = el("p", "push-route mono", `${preview.branch} → ${target}`);
        if (!preview.remoteOid)
            route.append(el("span", "push-add", "新建远端分支"));
        let forceStep = false;
        let timer;
        const finish = (action) => {
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            dialog.close();
            dialog.remove();
            resolve(action);
        };
        const cancel = () => finish("cancel");
        const footer = el("footer", "push-footer");
        const cancelButton = button("取消", cancel);
        cancelButton.autofocus = true;
        const push = button("推送", () => finish("push"), "push-primary");
        push.disabled = preview.behind > 0;
        if (push.disabled)
            push.title = "远端有未同步的提交，普通推送会被拒绝";
        const more = el("details", "push-more");
        const trigger = el("summary", "push-button push-primary");
        trigger.setAttribute("aria-label", "更多推送选项");
        trigger.append(icon("chevron-down"));
        more.append(trigger, button("强制推送", () => {
            forceStep = true;
            more.open = false;
            normal.hidden = true;
            force.hidden = false;
            back.focus();
        }, "push-danger push-force-option"));
        const normal = el("div", "push-actions");
        const split = el("div", "push-split");
        split.append(push, more);
        normal.append(el("span", "muted push-hint", "不会运行这个仓库的 pre-push 钩子"), cancelButton, split);
        const leaveForce = () => {
            forceStep = false;
            force.hidden = true;
            normal.hidden = false;
            trigger.focus();
        };
        const force = el("div", "push-actions push-force");
        force.hidden = true;
        const back = button("返回", leaveForce);
        force.append(el("p", "push-hint", preview.behind > 0
            ? `即将用本地分支覆盖 ${target}。远端那 ${preview.behind} 个你本地没有的提交会被覆盖，确认强制推送吗？`
            : `即将强制推送到 ${target}（带安全租约保护，若远端刚刚有新提交会被拒绝）。确认继续吗？`), back, button("确认强制推送", () => finish("force"), "push-danger"));
        footer.append(normal, force);
        dialog.append(title, route);
        if (preview.behind > 0)
            dialog.append(el("p", "push-behind", `远端有 ${preview.behind} 个你本地没有的提交，直接推送会被远端拒绝。建议先更新分支，或在下方按钮下拉里选择强制推送。`));
        const body = el("div", "push-columns");
        const commits = commitList(preview);
        const files = fileTree(preview);
        commits.id = "push-commits";
        files.id = "push-files";
        body.append(commits, files);
        const tabs = el("div", "push-tabs");
        tabs.setAttribute("role", "tablist");
        tabs.setAttribute("aria-label", "推送预览");
        const select = (tab) => {
            body.dataset.tab = tab;
            for (const [node, active] of [[commitsTab, tab === "commits"], [filesTab, tab === "files"]]) {
                node.setAttribute("aria-selected", String(active));
                node.tabIndex = active ? 0 : -1;
            }
        };
        const commitsTab = button(`提交 (${preview.aheadTotal})`, () => select("commits"));
        const filesTab = button(`文件 (${preview.filesTotal})`, () => select("files"));
        for (const [tab, panel] of [[commitsTab, commits], [filesTab, files]]) {
            tab.id = `${panel.id}-tab`;
            tab.setAttribute("role", "tab");
            tab.setAttribute("aria-controls", panel.id);
            panel.setAttribute("aria-labelledby", tab.id);
            panel.setAttribute("role", "tabpanel");
        }
        tabs.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                return;
            event.preventDefault();
            const next = body.dataset.tab === "commits" ? "files" : "commits";
            select(next);
            (next === "commits" ? commitsTab : filesTab).focus();
        });
        tabs.append(commitsTab, filesTab);
        select("commits");
        dialog.append(tabs, body, footer);
        dialog.addEventListener("cancel", (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (forceStep)
                leaveForce();
            else if (more.open) {
                more.open = false;
                trigger.focus();
            }
            else
                cancel();
        });
        dialog.addEventListener("keydown", (event) => {
            if (event.key === "Escape")
                event.stopPropagation();
        });
        let backdropDown = false;
        dialog.addEventListener("pointerdown", (event) => { backdropDown = event.target === dialog; });
        dialog.addEventListener("click", (event) => { if (backdropDown && event.target === dialog)
            cancel(); });
        document.body.append(dialog);
        try {
            dialog.showModal();
        }
        catch (error) {
            dialog.remove();
            reject(error);
            return;
        }
        timer = setTimeout(cancel, PUSH_TIMEOUT_MS);
        signal.addEventListener("abort", cancel, { once: true });
    });
}
