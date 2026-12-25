/**
 * 文件树与 Git 引用树共用的纯逻辑基元：
 * - 固定行高虚拟窗口计算（computeVirtualWindow）；
 * - 按 `/` 分段的路径前缀树构造、单孩子目录链合并、叶子统计（buildPathTrie / compactTrieChain）；
 * - 键盘树导航（computeTreeKeyAction）；
 * - 懒加载项目文件树存储（FileTreeStore）与 .gitignore 规则解析。
 */
import type { WorkspaceEntry, WorkspaceInvalidation, WorkspaceListing } from "../sdk/deskmate.ts";
import { normalizeRelPath, parentDir } from "./format.ts";
import type { FileGitDecoration, GitTone } from "./git-status.ts";

/** 一条忽略规则：segments 是按 `/` 切开的各段，`**` 单独成段时表示任意多层目录 */
export interface GitIgnoreRule { negated: boolean; dirOnly: boolean; anchored: boolean; segments: string[]; }

/**
 * 把 .gitignore 文本拆成匹配规则（注释、! 取反、目录尾斜杠、*、?、[字符类]、**、反斜杠转义）。
 * 以前每条规则编成一个正则：`[` 被当成字面量，`*.py[cod]`、`[Bb]in/` 这类规则不生效；
 * 连着几个 `*` 编出来的正则会多项式回溯，克隆来的仓库里一条怪规则就能把文件树页面卡死。现在手写匹配，不回溯。
 */
export function parseGitIgnore(text: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    // 行尾的空格不算，除非用反斜杠转义了；行首的空格是规则的一部分（照 git）
    let end = raw.length;
    while (end > 0 && raw[end - 1] === " " && raw[end - 2] !== "\\") end--;
    let p = raw.slice(0, end);
    if (!p.trim() || p.startsWith("#")) continue;
    const negated = p.startsWith("!");
    if (negated || p.startsWith("\\#") || p.startsWith("\\!")) p = p.slice(1);
    const dirOnly = p.endsWith("/");
    if (dirOnly) p = p.slice(0, -1);
    if (!p) continue;
    const anchored = p.includes("/");
    const segments = p.split("/").filter(Boolean);
    if (segments.length) rules.push({ negated, dirOnly, anchored, segments });
  }
  return rules;
}

/** pattern[p] 起的这一个单位（一个字、`?`、`[类]`、`\\字`）配不配得上 ch：配得上回它后面的位置，配不上回 -1 */
function matchUnit(pattern: string, p: number, ch: string): number {
  const c = pattern[p];
  if (c === "?") return p + 1;
  if (c === "\\" && p + 1 < pattern.length) return pattern[p + 1] === ch ? p + 2 : -1;
  if (c === "[") {
    let i = p + 1;
    const negate = pattern[i] === "!" || pattern[i] === "^";
    if (negate) i++;
    let hit = false;
    for (let first = true; i < pattern.length; first = false) {
      let lo = pattern[i] as string;
      if (lo === "]" && !first) return hit !== negate ? i + 1 : -1;
      if (lo === "\\" && i + 1 < pattern.length) lo = pattern[++i] as string;
      i++;
      let hi = lo;
      if (pattern[i] === "-" && i + 1 < pattern.length && pattern[i + 1] !== "]") {
        hi = pattern[i + 1] as string;
        if (hi === "\\" && i + 2 < pattern.length) { hi = pattern[i + 2] as string; i++; }
        i += 2;
      }
      if (ch >= lo && ch <= hi) hit = true;
    }
    // 没有闭合的 ]：这个 [ 就是个普通字符
  }
  return c === ch ? p + 1 : -1;
}

/** 一段路径名配一段模式。`*` 记下回退点、配不上时只往后挪一格重来：最坏是两者长度相乘，不会指数或高次回溯 */
function matchSegment(pattern: string, name: string): boolean {
  let p = 0, i = 0, starP = -1, starI = 0;
  while (i < name.length) {
    if (pattern[p] === "*") {
      while (pattern[p] === "*") p++;
      starP = p; starI = i;
      continue;
    }
    const next = p < pattern.length ? matchUnit(pattern, p, name[i] as string) : -1;
    if (next >= 0) { p = next; i++; }
    else if (starP >= 0) { p = starP; i = ++starI; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** 带目录的规则：各段依次配；`**` 段配任意多层（在末尾时至少一层——`a/**` 是 a 里面的东西，不含 a 自己） */
function matchSegments(pattern: readonly string[], parts: readonly string[]): boolean {
  let p = 0, i = 0, starP = -1, starI = 0;
  while (i < parts.length) {
    if (pattern[p] === "**") {
      if (p === pattern.length - 1) return true;
      starP = ++p; starI = i;
      continue;
    }
    if (p < pattern.length && matchSegment(pattern[p] as string, parts[i] as string)) { p++; i++; }
    else if (starP >= 0) { p = starP; i = ++starI; }
    else return false;
  }
  while (p < pattern.length - 1 && pattern[p] === "**") p++;
  return p === pattern.length;
}

export function isPathIgnoredByRules(relPath: string, isDir: boolean, rules: readonly GitIgnoreRule[]): boolean {
  const clean = normalizeRelPath(relPath);
  if (!clean) return false;
  const parts = clean.split("/");
  const base = parts[parts.length - 1] as string;
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    // 不带目录的规则在哪一层都算，只看名字；带目录的从项目根配起
    if (r.anchored ? matchSegments(r.segments, parts) : matchSegment(r.segments[0] as string, base)) ignored = !r.negated;
  }
  return ignored;
}

export interface VirtualWindow { start: number; end: number; totalHeight: number; offsetY: number; }

/** 计算固定行高虚拟列表的可见切片，保证同屏 DOM 行数严格受控。 */
export function computeVirtualWindow(
  totalCount: number, scrollTop: number, viewportHeight: number, rowHeight: number, overscan = 4,
): VirtualWindow {
  if (totalCount <= 0 || rowHeight <= 0) return { start: 0, end: 0, totalHeight: 0, offsetY: 0 };
  const rawStart = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visible = Math.ceil(Math.max(rowHeight, viewportHeight) / rowHeight);
  const start = Math.max(0, Math.min(totalCount, rawStart - overscan));
  const end = Math.min(totalCount, rawStart + visible + overscan);
  return { start, end, totalHeight: totalCount * rowHeight, offsetY: start * rowHeight };
}

/** 路径前缀树节点：供 Git 分支树等按 `/` 分段的层次树复用。 */
export interface PathTrieNode<T> {
  id: string;
  name: string;
  leaves: T[];
  children: Map<string, PathTrieNode<T>>;
  leafCount: number;
}

/** 把按 `/` 分段的条目插入路径前缀树，并自底向上汇总每个目录的真实叶子数。 */
export function buildPathTrie<T>(
  prefix: string,
  items: readonly T[],
  getSegments: (item: T) => readonly string[],
): PathTrieNode<T> {
  const root: PathTrieNode<T> = { id: prefix, name: "", leaves: [], children: new Map(), leafCount: 0 };
  for (const item of items) {
    const segs = getSegments(item);
    let cur = root;
    let acc = "";
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i] ?? "";
      if (!seg) continue;
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.children.get(seg);
      if (!next) {
        next = { id: `${prefix}:${acc}`, name: seg, leaves: [], children: new Map(), leafCount: 0 };
        cur.children.set(seg, next);
      }
      cur = next;
    }
    cur.leaves.push(item);
  }
  const countLeaves = (node: PathTrieNode<T>): number => {
    let total = node.leaves.length;
    for (const child of node.children.values()) total += countLeaves(child);
    node.leafCount = total;
    return total;
  };
  countLeaves(root);
  return root;
}

/**
 * 单孩子目录链合并：当一个目录没有直接叶子且只有一个子目录时，连成一行（如 `feat/login/oauth`）。
 * 与文件树的单子目录连行遵循同一条规则，返回终点节点、拼接名及沿途所有节点 ID。
 */
export function compactTrieChain<T>(start: PathTrieNode<T>): {
  node: PathTrieNode<T>;
  label: string;
  compactIds: string[];
} {
  let node = start;
  let label = start.name;
  const compactIds = [start.id];
  while (node.leaves.length === 0 && node.children.size === 1) {
    const onlyChild = node.children.values().next().value;
    if (!onlyChild) break;
    node = onlyChild;
    label = `${label}/${node.name}`;
    compactIds.push(node.id);
  }
  return { node, label, compactIds };
}

/** 树行通用键盘导航接口：文件树与 Git 引用树共用同一套方向键与回车规则。 */
export interface NavigableTreeRow {
  depth: number;
  expandable: boolean;
  expanded: boolean;
  interactive: boolean;
}

export type TreeKeyAction =
  | { type: "focus"; index: number }
  | { type: "expand"; index: number }
  | { type: "collapse"; index: number }
  | { type: "activate"; index: number }
  | null;

export function computeTreeKeyAction(
  rows: readonly NavigableTreeRow[],
  activeIndex: number,
  key: string,
): TreeKeyAction {
  return computeTreeKeyActionAt(rows.length, (i) => rows[i], activeIndex, key);
}

/**
 * 同上，但按下标取行，不要整份行数组：算一次按键只看当前行附近，调用方不用为每次按键把几万行各建一个对象。
 * PageUp / PageDown 一次挪 pageSize 行（落在不可交互的行上就近找）。
 */
export function computeTreeKeyActionAt(
  count: number,
  rowAt: (index: number) => NavigableTreeRow | undefined,
  activeIndex: number,
  key: string,
  pageSize = 10,
): TreeKeyAction {
  const cur = rowAt(activeIndex);
  if (!cur) return null;
  const findStep = (start: number, delta: number): number => {
    for (let i = start + delta; i >= 0 && i < count; i += delta) {
      if (rowAt(i)?.interactive) return i;
    }
    return -1;
  };
  const focus = (index: number): TreeKeyAction => (index >= 0 && index !== activeIndex ? { type: "focus", index } : null);
  if (key === "ArrowDown") return focus(findStep(activeIndex, 1));
  if (key === "ArrowUp") return focus(findStep(activeIndex, -1));
  if (key === "Home") return focus(findStep(-1, 1));
  if (key === "End") return focus(findStep(count, -1));
  if (key === "PageDown" || key === "PageUp") {
    const delta = key === "PageDown" ? 1 : -1;
    const want = Math.max(0, Math.min(count - 1, activeIndex + delta * Math.max(1, pageSize)));
    // 目标行不可交互（提示行）：先顺着方向往前找，到头了再往回找
    const at = rowAt(want)?.interactive ? want : findStep(want, delta) >= 0 ? findStep(want, delta) : findStep(want, -delta);
    return focus(at);
  }
  if (key === "ArrowRight") {
    if (cur.expandable && !cur.expanded) return { type: "expand", index: activeIndex };
    if (cur.expandable && cur.expanded) return focus(findStep(activeIndex, 1));
    return null;
  }
  if (key === "ArrowLeft") {
    if (cur.expandable && cur.expanded) return { type: "collapse", index: activeIndex };
    for (let i = activeIndex - 1; i >= 0; i--) {
      const row = rowAt(i);
      if (row?.interactive && row.depth < cur.depth) return { type: "focus", index: i };
    }
    return null;
  }
  if (key === "Enter" || key === " ") return { type: "activate", index: activeIndex };
  return null;
}

/**
 * 虚拟列表里哪一行是 Tab 停靠点。几千行都是按钮时每一行都是停靠点，键盘用户要按几千下 Tab 才出得去；
 * 改成整个列表只有一个停靠点（方向键在行之间走）：上次聚焦的那一行还挂在页面上就是它，
 * 滚走了就是当前挂着的第一条能聚焦的行。start / end 是挂着的下标范围（end 不含）。一条能聚焦的都没有回 -1。
 */
export function pickTabStop(start: number, end: number, preferred: number, focusable: (index: number) => boolean): number {
  if (preferred >= start && preferred < end && focusable(preferred)) return preferred;
  for (let i = start; i < end; i++) if (focusable(i)) return i;
  return -1;
}

/**
 * 键盘一行一行走时该滚到哪：那一行已经整行看得见就不动，在上面就滚到它贴着顶，在下面就滚到它贴着底。
 * （定位、跟随用的是「摆到视口 1/3 处」；拿它给逐行移动用的话，走到底边时一次跳 2/3 屏。）
 */
export function nearestScrollTop(index: number, rowHeight: number, scrollTop: number, viewHeight: number): number {
  const top = index * rowHeight;
  if (top < scrollTop) return top;
  if (top + rowHeight > scrollTop + viewHeight) return Math.max(0, top + rowHeight - viewHeight);
  return scrollTop;
}

export interface FlatTreeRow {
  path: string;
  name: string;
  /** 名字后面的淡色小字：按名字找文件时写它在哪个目录 */
  detail?: string;
  kind: WorkspaceEntry["kind"] | "notice";
  depth: number;
  expanded: boolean;
  loading: boolean;
  size?: number;
  gitBadge?: string;
  gitTone?: GitTone;
  dirtyDot?: Exclude<GitTone, "ignored">;
  dirtyCount?: number;
  compactPaths?: string[];
  ignored: boolean;
}

export interface FlattenOptions {
  fileDecorations?: ReadonlyMap<string, FileGitDecoration>;
  dirtyDirs?: ReadonlyMap<string, Exclude<GitTone, "ignored">>;
  dirtyDirCounts?: ReadonlyMap<string, number>;
  ignoredPaths?: ReadonlySet<string>;
  ignoreRules?: readonly GitIgnoreRule[];
  showIgnored: boolean;
  showHidden: boolean;
  filter?: string;
}

export interface InvalidationPlan { reloadDirs: string[]; reloadOpenFile: boolean; reloadGit: boolean; }

/** 纯逻辑文件树状态：懒加载目录缓存、预计算忽略集合、局部展开折叠、紧凑目录链与失效规划。 */
export class FileTreeStore {
  readonly expanded = new Set<string>();
  readonly listings = new Map<string, WorkspaceListing>();
  readonly loading = new Set<string>();
  readonly dirErrors = new Map<string, string>();
  selectedPath: string | null = null;
  private ignoreRules: readonly GitIgnoreRule[] = [];
  private readonly ruleIgnored = new Map<string, Set<string>>();

  reset(): void {
    this.expanded.clear(); this.listings.clear(); this.loading.clear();
    this.dirErrors.clear(); this.ruleIgnored.clear(); this.selectedPath = null;
  }

  setIgnoreRules(rules: readonly GitIgnoreRule[]): void {
    this.ignoreRules = rules;
    this.ruleIgnored.clear();
    if (rules.length) for (const [dir, listing] of this.listings) this.cacheDirIgnored(dir, listing);
  }

  hasListing(dir: string): boolean { return this.listings.has(normalizeRelPath(dir)); }
  collapseAll(): void { this.expanded.clear(); }

  /**
   * 让 workspace.changes 盯的目录：有列表的都要（收起的下次展开直接用缓存），根和展开着的排前面。
   * 盯不过来的收起目录丢掉缓存，展开时重拉，免得给出旧的
   */
  watchedDirs(limit: number): string[] {
    const keys = [...this.listings.keys()];
    const active = keys.filter((d) => this.isDirActive(d));
    const rest = keys.filter((d) => !this.isDirActive(d));
    const room = Math.max(0, limit - active.length);
    for (const d of rest.slice(room)) { this.listings.delete(d); this.ruleIgnored.delete(d); }
    return [...active.slice(0, limit), ...rest.slice(0, room)];
  }
  isDirActive(dir: string): boolean { const k = normalizeRelPath(dir); return k === "" || this.expanded.has(k); }

  setLoading(dir: string, active: boolean): void {
    const k = normalizeRelPath(dir);
    if (active) this.loading.add(k); else this.loading.delete(k);
  }

  setListing(dir: string, listing: WorkspaceListing): void {
    const k = normalizeRelPath(dir);
    this.listings.set(k, listing); this.loading.delete(k); this.dirErrors.delete(k);
    this.cacheDirIgnored(k, listing);
  }

  setDirError(dir: string, message: string): void {
    const k = normalizeRelPath(dir);
    this.loading.delete(k); this.dirErrors.set(k, message);
  }

  private cacheDirIgnored(dir: string, listing: WorkspaceListing): void {
    if (!this.ignoreRules.length) { this.ruleIgnored.delete(dir); return; }
    const set = new Set<string>();
    for (const e of listing.entries) {
      if (e.name === ".git") continue;
      if (isPathIgnoredByRules(dir ? `${dir}/${e.name}` : e.name, e.kind === "dir", this.ignoreRules)) set.add(e.name);
    }
    this.ruleIgnored.set(dir, set);
  }

  toggleDir(dir: string): { expanded: boolean; needsLoad: boolean } {
    const k = normalizeRelPath(dir);
    if (!k) return { expanded: true, needsLoad: !this.listings.has("") };
    if (this.expanded.delete(k)) return { expanded: false, needsLoad: false };
    this.expanded.add(k);
    return { expanded: true, needsLoad: !this.listings.has(k) };
  }

  toggleDirInRows(rows: readonly FlatTreeRow[], dir: string, opts: FlattenOptions): { rows: FlatTreeRow[]; expanded: boolean; needsLoad: boolean } {
    const key = normalizeRelPath(dir);
    const idx = rows.findIndex((r) => r.path === key && r.kind === "dir");
    const cur = idx >= 0 ? rows[idx] : undefined;
    if (cur?.compactPaths && cur.expanded) {
      for (const p of cur.compactPaths) this.expanded.delete(p);
      return { rows: this.flatten(opts), expanded: false, needsLoad: false };
    }
    const { expanded, needsLoad } = this.toggleDir(key);
    if ((opts.filter?.trim() ?? "") || !cur || cur.compactPaths) return { rows: this.flatten(opts), expanded, needsLoad };

    if (!expanded) {
      let end = idx + 1;
      while (end < rows.length && rows[end]!.depth > cur.depth) end++;
      const dirtyDot = opts.dirtyDirs?.get(key);
      const dirtyCount = opts.dirtyDirCounts?.get(key);
      const nextRow: FlatTreeRow = { ...cur, expanded: false, loading: false };
      if (dirtyDot) nextRow.dirtyDot = dirtyDot; else delete nextRow.dirtyDot;
      if (dirtyCount) nextRow.dirtyCount = dirtyCount; else delete nextRow.dirtyCount;
      return { rows: [...rows.slice(0, idx), nextRow, ...rows.slice(end)], expanded, needsLoad };
    }
    const inserted = needsLoad ? [] : this.flattenSubtree(key, cur.depth + 1, opts);
    if (!needsLoad && inserted.length === 1 && inserted[0]?.kind === "dir") return { rows: this.flatten(opts), expanded, needsLoad };
    const nextRow: FlatTreeRow = { ...cur, expanded: true, loading: needsLoad };
    delete nextRow.dirtyDot; delete nextRow.dirtyCount;
    return { rows: [...rows.slice(0, idx), nextRow, ...inserted, ...rows.slice(idx + 1)], expanded, needsLoad };
  }

  expandAncestors(relPath: string): string[] {
    const clean = normalizeRelPath(relPath);
    if (!clean) return this.listings.has("") ? [] : [""];
    const parts = clean.split("/");
    const missing: string[] = this.listings.has("") ? [] : [""];
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : (parts[i] ?? "");
      this.expanded.add(acc);
      if (!this.listings.has(acc)) missing.push(acc);
    }
    return missing;
  }

  planInvalidation(notice: WorkspaceInvalidation, openFilePath: string | null): InvalidationPlan {
    const openClean = openFilePath ? normalizeRelPath(openFilePath) : null;
    if (notice.resyncRequired) {
      for (const dir of [...this.listings.keys()]) {
        if (dir !== "" && !this.expanded.has(dir)) { this.listings.delete(dir); this.ruleIgnored.delete(dir); }
      }
      return { reloadDirs: ["", ...[...this.expanded].sort()], reloadOpenFile: Boolean(openClean), reloadGit: true };
    }
    const touchedDirs = new Set<string>(notice.invalidatedDirs.map(normalizeRelPath));
    const touchedFiles = new Set<string>();
    for (const raw of notice.invalidatedFiles) {
      const f = normalizeRelPath(raw);
      if (f) { touchedFiles.add(f); touchedDirs.add(parentDir(f)); }
    }
    const reloadDirs: string[] = [];
    for (const dir of touchedDirs) {
      if (this.isDirActive(dir)) reloadDirs.push(dir);
      else { this.listings.delete(dir); this.ruleIgnored.delete(dir); }
    }
    reloadDirs.sort();
    const reloadOpenFile = Boolean(openClean && (touchedFiles.has(openClean) || (notice.dirsOnly && touchedDirs.has(parentDir(openClean)))));
    return { reloadDirs, reloadOpenFile, reloadGit: Boolean(notice.git?.worktree || notice.git?.shared) };
  }

  flattenSubtree(dir: string, startDepth: number, opts: FlattenOptions): FlatTreeRow[] {
    if (opts.ignoreRules && opts.ignoreRules !== this.ignoreRules) this.setIgnoreRules(opts.ignoreRules);
    const query = opts.filter?.trim().toLowerCase() ?? "";
    const rows: FlatTreeRow[] = [];

    const visibleEntriesOf = (d: string) => {
      const listing = this.listings.get(d);
      if (!listing) return [];
      const dirIgnored = this.ruleIgnored.get(d);
      const out: { entry: WorkspaceEntry; fullPath: string; deco?: FileGitDecoration; ignored: boolean }[] = [];
      for (const entry of listing.entries) {
        if (entry.name === ".git") continue;
        const fullPath = d ? `${d}/${entry.name}` : entry.name;
        const deco = opts.fileDecorations?.get(fullPath);
        const ignored = Boolean(deco?.ignored) || Boolean(opts.ignoredPaths?.has(fullPath)) || Boolean(dirIgnored?.has(entry.name));
        if ((!opts.showIgnored && ignored) || (!opts.showHidden && entry.name.startsWith(".") && !deco)) continue;
        out.push({ entry, fullPath, ...(deco ? { deco } : {}), ignored });
      }
      return out;
    };

    const visit = (curDir: string, depth: number): void => {
      const listing = this.listings.get(curDir);
      if (!listing) {
        const err = this.dirErrors.get(curDir);
        if (err && !query) rows.push({ path: `${curDir ? `${curDir}/` : ""}__error__`, name: `读取失败：${err}`, kind: "notice", depth, expanded: false, loading: false, ignored: false });
        return;
      }
      for (const item of visibleEntriesOf(curDir)) {
        const { entry, deco, ignored } = item;
        let fullPath = item.fullPath;
        let name = entry.name;
        const isDir = entry.kind === "dir";
        let compactPaths: string[] | undefined;

        if (isDir && !query && this.expanded.has(fullPath)) {
          while (this.expanded.has(fullPath)) {
            const sub = this.listings.get(fullPath);
            if (!sub || sub.truncated) break;
            const subVis = visibleEntriesOf(fullPath);
            if (subVis.length !== 1 || subVis[0]!.entry.kind !== "dir") break;
            if (!compactPaths) compactPaths = [fullPath];
            fullPath = subVis[0]!.fullPath;
            name = `${name}/${subVis[0]!.entry.name}`;
            compactPaths.push(fullPath);
          }
        }
        const isExpanded = isDir && this.expanded.has(fullPath);
        const dirtyDot = isDir && !isExpanded ? opts.dirtyDirs?.get(fullPath) : undefined;
        const dirtyCount = isDir && !isExpanded ? opts.dirtyDirCounts?.get(fullPath) : undefined;
        const row: FlatTreeRow = {
          path: fullPath, name, kind: entry.kind, depth, expanded: isExpanded, loading: isDir && this.loading.has(fullPath),
          ...(entry.size !== undefined ? { size: entry.size } : {}),
          ...(deco ? { gitBadge: deco.badge, gitTone: deco.tone } : {}),
          ...(dirtyDot ? { dirtyDot } : {}), ...(dirtyCount ? { dirtyCount } : {}),
          ...(compactPaths ? { compactPaths } : {}), ignored,
        };
        if (!query) {
          rows.push(row);
          if (isExpanded) visit(fullPath, depth + 1);
        } else {
          const hit = entry.name.toLowerCase().includes(query) || fullPath.toLowerCase().includes(query);
          const before = rows.length;
          rows.push(row);
          if (isExpanded) visit(fullPath, depth + 1);
          if (!hit && rows.length === before + 1) rows.pop();
        }
      }
      if (listing.truncated && !query) {
        rows.push({ path: `${curDir ? `${curDir}/` : ""}__truncated__`, name: "目录条目过多，已按上限截断展示", kind: "notice", depth, expanded: false, loading: false, ignored: false });
      }
    };

    visit(normalizeRelPath(dir), startDepth);
    return rows;
  }

  flatten(opts: FlattenOptions): FlatTreeRow[] { return this.flattenSubtree("", 0, opts); }
}

/**
 * 列表数据换了一批之后，键盘焦点该落回哪一行：原来那一行（按 keyOf 认）还在就回它，
 * 认不出来（没给 keyOf、那一行没了）就留在原来的位置上，列表变短了落到最后一行。空列表回 -1。
 */
export function rowToRefocus<T>(
  items: readonly T[],
  prevIndex: number,
  prevItem: T | undefined,
  keyOf?: (item: T) => string | undefined,
): number {
  if (items.length === 0) return -1;
  const key = keyOf && prevItem !== undefined ? keyOf(prevItem) : undefined;
  if (keyOf && key !== undefined) {
    const at = items[prevIndex];
    if (at !== undefined && keyOf(at) === key) return prevIndex;
    const found = items.findIndex((item) => keyOf(item) === key);
    if (found >= 0) return found;
  }
  return Math.max(0, Math.min(items.length - 1, prevIndex));
}
