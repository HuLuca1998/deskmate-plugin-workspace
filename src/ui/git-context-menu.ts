/**
 * 分支树上下文菜单组件（支持鼠标右键与键盘 ContextMenu / Shift+F10 打开）：
 * 复用 FloatingContextMenu 处理视口定位、键盘导航与焦点归还。
 */
import type { RefMenuItem } from "../core/git-actions.ts";
import { FloatingContextMenu } from "./context-menu.ts";
import { el } from "./icons.ts";

export type ActionRefMenuItem = Extract<RefMenuItem, { kind: "action" }>;

export class GitContextMenu {
  private readonly host = new FloatingContextMenu();

  get isOpen(): boolean { return this.host.isOpen; }

  open(opts: {
    items: readonly RefMenuItem[];
    x: number;
    y: number;
    returnFocusEl: HTMLElement | null;
    onSelect: (item: ActionRefMenuItem) => void;
  }): void {
    this.host.close(false, true);
    if (opts.items.length === 0) return;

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
      if (item.hint) copy.appendChild(el("span", "git-ctx-hint", item.hint));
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

  close(restoreFocus: boolean, immediate = false): void {
    this.host.close(restoreFocus, immediate);
  }

  dispose(): void {
    this.host.dispose();
  }
}
