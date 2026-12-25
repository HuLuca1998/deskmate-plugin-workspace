import { FloatingContextMenu } from "./context-menu.js";
import { el } from "./icons.js";
export class GitContextMenu {
    host = new FloatingContextMenu();
    get isOpen() { return this.host.isOpen; }
    open(opts) {
        this.host.close(false, true);
        if (opts.items.length === 0)
            return;
        const pop = el("div", "menu-popover git-ctx-menu");
        pop.setAttribute("role", "menu");
        for (const item of opts.items) {
            if (item.kind === "sep") {
                pop.appendChild(el("div", "menu-sep"));
                continue;
            }
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "menu-item git-ctx-item";
            btn.setAttribute("role", "menuitem");
            btn.dataset.actionId = item.id;
            const copy = el("span", "git-ctx-copy");
            copy.appendChild(el("span", "menu-item-label", item.label));
            if (item.hint)
                copy.appendChild(el("span", "git-ctx-hint", item.hint));
            btn.appendChild(copy);
            btn.addEventListener("click", () => {
                // 焦点还给原来那一行（键盘开的菜单选完不用再 Tab 回来）；选的动作要是把列表重画了，虚拟列表会认回同一行
                this.host.close(true, true);
                opts.onSelect(item);
            });
            pop.appendChild(btn);
        }
        this.host.open(pop, { x: opts.x, y: opts.y, minWidth: 180, returnFocusEl: opts.returnFocusEl });
    }
    close(restoreFocus, immediate = false) {
        this.host.close(restoreFocus, immediate);
    }
    dispose() {
        this.host.dispose();
    }
}
