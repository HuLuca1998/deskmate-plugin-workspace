/**
 * 构建插件：把 src/ 编译到 dist/（排除 *.test.ts），再把 ui/ 下的 HTML/CSS 拷到 dist/ui/。
 * 优先使用本地 tsc（若已安装）；未安装时使用 Node 25 内置 stripTypeScriptTypes 剥离类型并重写相对 .ts 引用。
 * 打包完成后打印各页面首包体积（原始 + gzip），确保满足 < 100 KB gzip 预算。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = fileURLToPath(new URL("..", import.meta.url));
const srcDir = path.join(root, "src");
const uiDir = path.join(root, "ui");
const distDir = path.join(root, "dist");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** 将相对 .ts 导入改写为 .js（兼容单行与多行 import/export 及动态 import）。 */
function rewriteTsImports(code: string): string {
  return code
    .replace(/(\bfrom\s*["'])(\.\.?\/[^"']+)\.ts(["'])/g, "$1$2.js$3")
    .replace(/(\bimport\s*["'])(\.\.?\/[^"']+)\.ts(["'])/g, "$1$2.js$3")
    .replace(/(\bimport\s*\(\s*["'])(\.\.?\/[^"']+)\.ts(["']\s*\))/g, "$1$2.js$3");
}

function compileWithNode(): void {
  for (const file of walk(srcDir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const rel = path.relative(srcDir, file);
    const outPath = path.join(distDir, rel.replace(/\.ts$/, ".js"));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const raw = fs.readFileSync(file, "utf8");
    const stripped = stripTypeScriptTypes(raw, { mode: "strip" });
    const rewritten = rewriteTsImports(stripped);
    // 清理剥离类型后留下的大段空行，减小产物体积
    const compacted = rewritten.replace(/\n{3,}/g, "\n\n").trim() + "\n";
    fs.writeFileSync(outPath, compacted, "utf8");
  }
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, "ui"), { recursive: true });

const tscBin = path.join(root, "node_modules", ".bin", "tsc");
if (fs.existsSync(tscBin)) {
  execFileSync(tscBin, ["-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
} else {
  compileWithNode();
}

/** 递归收集入口 JS 的静态 ESM 依赖（不含动态 import()），生成 modulepreload 列表。 */
function collectStaticModules(entryFile: string, htmlDir: string): string[] {
  const visited = new Set<string>();
  const ordered: string[] = [];
  const staticImportRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.\.?\/[^"']+\.js)["']/g;
  const visit = (file: string): void => {
    const abs = path.resolve(file);
    if (visited.has(abs) || !fs.existsSync(abs)) return;
    visited.add(abs);
    const code = fs.readFileSync(abs, "utf8");
    for (const m of code.matchAll(staticImportRe)) {
      const spec = m[1];
      if (!spec) continue;
      visit(path.resolve(path.dirname(abs), spec));
    }
    ordered.push(abs);
  };
  visit(entryFile);
  return ordered.map((abs) => {
    const rel = path.relative(htmlDir, abs).split(path.sep).join("/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  });
}

for (const file of walk(uiDir)) {
  const rel = path.relative(uiDir, file);
  const outPath = path.join(distDir, "ui", rel);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (rel.endsWith(".html")) {
    let html = fs.readFileSync(file, "utf8");
    const m = /<script\s+type="module"\s+src="([^"]+)"><\/script>/.exec(html);
    if (m?.[1]) {
      const htmlDir = path.dirname(outPath);
      const entry = path.resolve(htmlDir, m[1]);
      const mods = collectStaticModules(entry, htmlDir);
      const links = mods.map((href) => `    <link rel="modulepreload" href="${href}" />`).join("\n");
      if (links) html = html.replace(m[0], `${links}\n    ${m[0]}`);
    }
    fs.writeFileSync(outPath, html, "utf8");
  } else {
    fs.copyFileSync(file, outPath);
  }
}

// 统计 dist/ 内全部文件及两个菜单页面的首包体积（原始 + gzip）
const allFiles = walk(distDir).sort();
let totalRaw = 0;
let totalGzip = 0;

function measure(relPaths: string[]): { raw: number; gzip: number } {
  let raw = 0;
  let gzip = 0;
  for (const rel of relPaths) {
    const full = path.join(distDir, rel);
    if (!fs.existsSync(full)) continue;
    const buf = fs.readFileSync(full);
    raw += buf.byteLength;
    gzip += gzipSync(buf, { level: 9 }).byteLength;
  }
  return { raw, gzip };
}

for (const file of allFiles) {
  const buf = fs.readFileSync(file);
  totalRaw += buf.byteLength;
  totalGzip += gzipSync(buf, { level: 9 }).byteLength;
}

const filesPageAssets = [
  "ui/files.html",
  "ui/common.css",
  "ui/files.css",
  "ui/files-page.js",
  "ui/files-preview.js",
  "ui/markdown-view.js",
  "ui/files-tree-pane.js",
  "ui/files-crumbs.js",
  "ui/page-runtime.js",
  "ui/icons.js",
  "ui/project-bar.js",
  "ui/virtual-list.js",
  "sdk/deskmate.js",
  "core/settings.js",
  "core/tree.js",
  "core/files-state.js",
  "core/open-follow.js",
  "core/markdown.js",
  "core/git-status.js",
  "core/git-view.js",
  "core/highlight.js",
  "core/highlight-lang.js",
  "core/highlight-markup.js",
  "core/format.js",
];

const gitPageAssets = [
  "ui/git.html",
  "ui/common.css",
  "ui/git.css",
  "ui/git-page.js",
  "ui/git-lists.js",
  "ui/git-detail.js",
  "ui/page-runtime.js",
  "ui/icons.js",
  "ui/project-bar.js",
  "ui/virtual-list.js",
  "sdk/deskmate.js",
  "core/tree.js",
  "core/open-follow.js",
  "core/git-status.js",
  "core/git-view.js",
  "core/diff.js",
  "core/format.js",
];

const filesSize = measure(filesPageAssets);
const gitSize = measure(gitPageAssets);

const kb = (n: number) => `${(n / 1024).toFixed(2)} KB`;
console.log(`built dist/ (${allFiles.length} files)`);
console.log(`  dist total: ${kb(totalRaw)} raw / ${kb(totalGzip)} gzip`);
console.log(`  files page: ${kb(filesSize.raw)} raw / ${kb(filesSize.gzip)} gzip`);
console.log(`  git page:   ${kb(gitSize.raw)} raw / ${kb(gitSize.gzip)} gzip`);
