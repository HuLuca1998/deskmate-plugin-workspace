/** 极简 16×16 线性图标工厂（模板 cloneNode 缓存）与图标动作按钮构造器。 */
const SVG_NS = "http://www.w3.org/2000/svg";

const PATHS = {
  folder: ["M2.5 4.5a1.5 1.5 0 0 1 1.5-1.5h3.1l1.4 1.6h4a1.5 1.5 0 0 1 1.5 1.5v5.9a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5Z"],
  "folder-open": ["M2.5 12.2V4.5a1.4 1.4 0 0 1 1.4-1.4h3l1.3 1.5h3.9a1.4 1.4 0 0 1 1.4 1.4v1", "M2.5 12.2l1.2-4.7a1.2 1.2 0 0 1 1.15-.9h8.6a.9.9 0 0 1 .87 1.13l-1.02 4.17a1.2 1.2 0 0 1-1.15.9H3.7a1.2 1.2 0 0 1-1.2-1.2Z"],
  file: ["M4 2.5h5.2L12.5 5.8V13a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z", "M9 2.5V6h3.5"],
  "file-code": ["M4 2.5h5.2L12.5 5.8V13a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z", "M6.4 8.5L5.1 9.8l1.3 1.3", "M9.6 8.5l1.3 1.3-1.3 1.3"],
  "file-image": ["M3 3.5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z", "M5.5 6.2a.8.8 0 1 0 0 .01", "M3.5 11.8l3.1-3.1 2.2 2.2 1.6-1.6 2.1 2.5"],
  "chevron-right": ["M6 3.75L10.25 8 6 12.25"],
  "chevron-down": ["M3.75 6L8 10.25 12.25 6"],
  refresh: ["M13 8a5 5 0 1 1-1.35-3.42", "M13 3.2v2.9h-2.9"],
  "collapse-all": ["M5 2.5L8 5.2l3-2.7", "M3.2 8h9.6", "M5 13.5L8 10.8l3 2.7"],
  wrap: ["M2.5 4.5h11", "M2.5 8h8.5a2 2 0 1 1 0 4H8.5", "M10 10.5L8.3 12 10 13.5", "M2.5 12h3.5"],
  eye: ["M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8Z", "M8 6.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4Z"],
  "eye-off": ["M2.2 2.2l11.6 11.6", "M6.6 4.05A6.2 6.2 0 0 1 8 3.8c3.9 0 6.2 4.2 6.2 4.2a11.3 11.3 0 0 1-2.1 2.6", "M4.4 5.3A11.3 11.3 0 0 0 1.8 8s2.3 4.2 6.2 4.2c1.1 0 2.1-.3 2.9-.75"],
  search: ["M7.2 2.8a4.4 4.4 0 1 0 0 8.8 4.4 4.4 0 0 0 0-8.8Z", "M10.5 10.5L13.5 13.5"],
  x: ["M4.2 4.2l7.6 7.6", "M11.8 4.2l-7.6 7.6"],
  "git-branch": ["M5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", "M5 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", "M11 4.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", "M5 6.5V10", "M11 7.5c0 2.2-1.8 3.2-4.5 3.8"],
  "git-commit": ["M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z", "M2 8h3.5", "M10.5 8H14"],
  "git-diff": ["M4.5 3.2v4.6", "M2.2 5.5h4.6", "M9.2 10.5h4.6", "M3.5 12.5l9-9"],
  "git-merge": ["M4.5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", "M4.5 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", "M11.5 9.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z", "M4.5 6.5V10", "M4.5 6.5c1.5 2 3 3 5.5 3.8"],
  layers: ["M8 2.4L2.2 5.6 8 8.8l5.8-3.2L8 2.4Z", "M2.2 8.4L8 11.6l5.8-3.2", "M2.2 11.2L8 14.2l5.8-3"],
  archive: ["M2.5 3.2h11v2.6h-11Z", "M3.5 5.8v6.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V5.8", "M6.5 8.8h3"],
  "arrow-left": ["M12.5 8H3.8", "M7.2 4.5L3.7 8l3.5 3.5"],
  shield: ["M8 2.2l5 2v3.6c0 3.2-2.1 5.3-5 6.2-2.9-.9-5-3-5-6.2V4.2l5-2Z", "M8 6v2.6", "M8 10.7h.01"],
  alert: ["M8 2.6L14 13H2L8 2.6Z", "M8 6.4v3.2", "M8 11.4h.01"],
  cloud: ["M4.8 12.2h6.8a2.5 2.5 0 0 0 .3-4.98A3.8 3.8 0 0 0 4.6 6.4a2.8 2.8 0 0 0 .2 5.8Z"],
  "more-down": ["M4 6l4 4 4-4", "M4 9.5l4 4 4-4"],
  "lock-open": ["M3.5 7.5h9a1.2 1.2 0 0 1 1.2 1.2v4.1a1.2 1.2 0 0 1-1.2 1.2h-9a1.2 1.2 0 0 1-1.2-1.2V8.7a1.2 1.2 0 0 1 1.2-1.2Z", "M5.5 7.5V5.1a2.5 2.5 0 0 1 4.65-1.25", "M8 10.3v1.3"],
  follow: ["M8 2.2v2.1", "M8 11.7v2.1", "M2.2 8h2.1", "M11.7 8h2.1", "M8 4.4a3.6 3.6 0 1 0 0 7.2 3.6 3.6 0 0 0 0-7.2Z", "M8 7.2a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6Z"],
  "follow-paused": ["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z", "M6.5 5.8v4.4", "M9.5 5.8v4.4"],
  "book-open": ["M2.3 3.8h3.9A2.2 2.2 0 0 1 8 5.2a2.2 2.2 0 0 1 1.8-1.4h3.9v8.8H9.8A1.8 1.8 0 0 0 8 13.7a1.8 1.8 0 0 0-1.8-1.1H2.3Z", "M8 5.2v8.4"],
  code: ["M5.6 4.6L2.4 8l3.2 3.4", "M10.4 4.6L13.6 8l-3.2 3.4", "M9 3.6l-2 8.8"],
  locate: ["M8 2.2v2.2", "M8 11.6v2.2", "M2.2 8h2.2", "M11.6 8h2.2", "M8 4.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Z"],
  more: ["M3.5 8a.8.8 0 1 0 0 .01", "M8 8a.8.8 0 1 0 0 .01", "M12.5 8a.8.8 0 1 0 0 .01"],
  check: ["M3.5 8.2L6.6 11.3L12.5 4.8"],
  "at-sign": ["M8 5.3a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4Z", "M10.7 5.3v3.4a2 2 0 0 0 4 0V8a6.7 6.7 0 1 0-2.7 5.4"],
  clock: ["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z", "M8 5v3.2l2.2 1.4"],
  "external-link": ["M9.5 2.5h4v4", "M13.5 2.5L7.5 8.5", "M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3"],
  "corner-up-left": ["M6.5 4.2L3 7.7l3.5 3.5", "M3.2 7.7h6.6a3.2 3.2 0 0 1 3.2 3.2V12.5"],
  "panel-left": ["M2.5 3.2h11a1 1 0 0 1 1 1v7.6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4.2a1 1 0 0 1 1-1Z", "M6 3.2v9.6"],
  download: ["M8 2.6v7.4", "M5.2 7.4L8 10.2l2.8-2.8", "M3 12.8h10"],
  upload: ["M8 10.4V3", "M5.2 5.6L8 2.8l2.8 2.8", "M3 12.8h10"],
  "expand-all": ["M5 5.4L8 2.6l3 2.8", "M5 10.6L8 13.4l3-2.8"],
  star: ["M8 2.3l1.75 3.55 3.92.57-2.83 2.76.67 3.9L8 11.24 4.49 13.08l.67-3.9-2.83-2.76 3.92-.57Z"],
  tag: ["M2.8 8.3V3.8a1 1 0 0 1 1-1h4.5l4.9 4.9a1.1 1.1 0 0 1 0 1.56l-3.94 3.94a1.1 1.1 0 0 1-1.56 0Z", "M5.7 5.7h.01"],
  "chevron-up": ["M3.75 10L8 5.75 12.25 10"],
} as const;

export type IconName = keyof typeof PATHS;
const CACHE = new Map<IconName, SVGSVGElement>();

export function icon(name: IconName, extraClass = ""): SVGSVGElement {
  let tpl = CACHE.get(name);
  if (!tpl) {
    tpl = document.createElementNS(SVG_NS, "svg");
    tpl.setAttribute("viewBox", "0 0 16 16");
    tpl.setAttribute("aria-hidden", "true");
    tpl.setAttribute("class", "ic");
    for (const d of PATHS[name]) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      tpl.appendChild(p);
    }
    CACHE.set(name, tpl);
  }
  const svg = tpl.cloneNode(true) as SVGSVGElement;
  if (extraClass) svg.setAttribute("class", `ic ${extraClass}`);
  return svg;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function iconButton(name: IconName, label: string, onClick: (ev: MouseEvent) => void, extraClass = ""): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = extraClass ? `ibtn ${extraClass}` : "ibtn";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.appendChild(icon(name));
  btn.addEventListener("click", onClick);
  return btn;
}
