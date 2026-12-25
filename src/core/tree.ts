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

export interface GitIgnoreRule { negated: boolean; dirOnly: boolean; anchored: boolean; regex: RegExp; }

/** 将 .gitignore 文本编译为轻量匹配规则（支持注释、!取反、目录尾斜杠、*、?、**）。 */
export function parseGitIgnore(text: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let p = raw.trim();
    if (!p || p.startsWith("#")) continue;
    const negated = p.startsWith("!");
    if (negated || p.startsWith("\\#") || p.startsWith("\\!")) p = p.slice(1);
    const dirOnly = p.endsWith("/");
    if (dirOnly) p = p.slice(0, -1);
    if (!p) continue;
    const anchored = p.includes("/");
    if (p.startsWith("/")) p = p.slice(1);
    let re = "";
    for (let i = 0; i < p.length; i++) {
      const ch = p[i] ?? "";
      if (ch === "*") {
        if (p[i + 1] === "*") { re += p[i + 2] === "/" ? ((i += 2), "(?:.*/)?") : ((i += 1), ".*"); }
        else re += "[^/]*";
      } else re += ch === "?" ? "[^/]" : ".+^${}()|[]\\".includes(ch) ? `\\${ch}` : ch;
    }
    rules.push({ negated, dirOnly, anchored, regex: new RegExp(anchored ? `^${re}$` : `(?:^|/)${re}$`) });
  }
  return rules;
}

export function isPathIgnoredByRules(relPath: string, isDir: boolean, rules: readonly GitIgnoreRule[]): boolean {
  const clean = normalizeRelPath(relPath);
  if (!clean) return false;
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.regex.test(clean)) ignored = !r.negated;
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
  const cur = rows[activeIndex];
  if (!cur) return null;
  const findStep = (start: number, delta: number): number => {
    for (let i = start + delta; i >= 0 && i < rows.length; i += delta) {
      if (rows[i]?.interactive) return i;
    }
    return -1;
  };
  if (key === "ArrowDown") {
    const next = findStep(activeIndex, 1);
    return next >= 0 ? { type: "focus", index: next } : null;
  }
  if (key === "ArrowUp") {
    const prev = findStep(activeIndex, -1);
    return prev >= 0 ? { type: "focus", index: prev } : null;
  }
  if (key === "Home") {
    const first = findStep(-1, 1);
    return first >= 0 ? { type: "focus", index: first } : null;
  }
  if (key === "End") {
    const last = findStep(rows.length, -1);
    return last >= 0 ? { type: "focus", index: last } : null;
  }
  if (key === "ArrowRight") {
    if (cur.expandable && !cur.expanded) return { type: "expand", index: activeIndex };
    if (cur.expandable && cur.expanded) {
      const next = findStep(activeIndex, 1);
      return next >= 0 ? { type: "focus", index: next } : null;
    }
    return null;
  }
  if (key === "ArrowLeft") {
    if (cur.expandable && cur.expanded) return { type: "collapse", index: activeIndex };
    for (let i = activeIndex - 1; i >= 0; i--) {
      if (rows[i]!.interactive && rows[i]!.depth < cur.depth) return { type: "focus", index: i };
    }
    return null;
  }
  if (key === "Enter" || key === " ") return { type: "activate", index: activeIndex };
  return null;
}

export interface FlatTreeRow {
  path: string;
  name: string;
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
