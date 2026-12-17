/**
 * 构建插件：把 src/ 编译到 dist/（排除 *.test.ts），再把 ui/ 下的 HTML/CSS 拷到 dist/ui/。
 * 清单里的 tools（给 agent 的工具）和 commands（长命令的超时）从源码生成，不手抄（插件接口 3.0）。
 * 优先使用本地 tsc（若已安装）；未安装时使用 Node 内置 stripTypeScriptTypes 剥离类型并重写相对 .ts 引用。
 * 打包完成后打印三个会话视图（tree / preview / git）的首包体积（原始 + gzip）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { TOOL_SPECS } from "../src/core/agent-tools.ts";
import { COMMAND_TIMEOUTS } from "../src/host/backend.ts";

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
    const compacted = rewritten.replace(/\n{3,}/g, "\n\n").trim() + "\n";
    fs.writeFileSync(outPath, compacted, "utf8");
  }
}

/** 清单的 tools、commands 换成源码里的；别的字段和顺序不动 */
function syncManifest(): void {
  const file = path.join(root, "deskmate-plugin.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const generated: Record<string, unknown> = {
    tools: TOOL_SPECS,
    commands: Object.fromEntries(Object.entries(COMMAND_TIMEOUTS).map(([name, timeout]) => [name, { timeout }])),
  };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key in generated) continue;
    out[key] = value;
    if (key === "permissions") Object.assign(out, generated);
  }
  for (const [key, value] of Object.entries(generated)) if (!(key in out)) out[key] = value;
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`, "utf8");
}

syncManifest();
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

const pageModules = new Map<string, string[]>();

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
      pageModules.set(rel, mods.map((href) => path.relative(distDir, path.resolve(htmlDir, href))));
      const links = mods.map((href) => `    <link rel="modulepreload" href="${href}" />`).join("\n");
      if (links) html = html.replace(m[0], `${links}\n    ${m[0]}`);
    }
    fs.writeFileSync(outPath, html, "utf8");
  } else {
    fs.copyFileSync(file, outPath);
  }
}

const allFiles = walk(distDir).sort();
let totalRaw = 0;
let totalGzip = 0;

function measure(relPaths: string[]): { raw: number; gzip: number } {
  let raw = 0;
  let gzip = 0;
  for (const rel of new Set(relPaths)) {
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

const kb = (n: number) => `${(n / 1024).toFixed(2)} KB`;
console.log(`built dist/ (${allFiles.length} files)`);
console.log(`  dist total:   ${kb(totalRaw)} raw / ${kb(totalGzip)} gzip`);
for (const name of ["tree", "preview", "git"] as const) {
  const html = `${name}.html`;
  const assets = [`ui/${html}`, "ui/common.css", `ui/${name}.css`, ...(pageModules.get(html) ?? [])];
  const sz = measure(assets);
  console.log(`  ${name.padEnd(7)} view: ${kb(sz.raw)} raw / ${kb(sz.gzip)} gzip`);
}
