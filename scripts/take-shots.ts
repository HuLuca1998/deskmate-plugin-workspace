/**
 * 无头全场景截图与性能压测脚本（Playwright）：
 * - 三视图 × 深浅双主题 × 全尺寸矩阵：
 *   - 文件树：240×640、600×200
 *   - 预览：520×640、340×640、900×200
 *   - Git：1200×260、1200×160、420×640
 * - 状态图：200+ 分支树（展开 / 全折叠 / 筛选中）、未授权（树 240×640 & Git 1200×160）、空态（预览带最近文件 & 空项目树）；
 * - 性能压测：2000 条分支引用树滚动帧间隔 + 5 万文件树滚动帧间隔。
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const shotsDir = path.join(root, "tmp", "shots");
fs.rmSync(shotsDir, { recursive: true, force: true });
fs.mkdirSync(shotsDir, { recursive: true });

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".svg": "image/svg+xml",
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
  const full = path.resolve(root, `.${urlPath}`);
  if (!full.startsWith(root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end("Not found"); return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(full).toLowerCase()] ?? "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}/dev/preview.html`;

const pwPath = [
  ...(process.env.PLAYWRIGHT_MODULE ? [process.env.PLAYWRIGHT_MODULE] : []),
  path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "playwright", "index.mjs"),
].find((p) => fs.existsSync(p));
if (!pwPath) { server.close(); throw new Error("未找到 Playwright 模块"); }
const { chromium } = (await import(pathToFileURL(pwPath).href)) as { chromium: any };

const browser = await chromium.launch({ headless: true });
const errors: string[] = [];

async function withPage(fn: (page: any) => Promise<void>, viewport = { width: 900, height: 640 }): Promise<void> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (e: Error) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (msg: any) => { if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`); });
  try { await fn(page); } finally { await context.close(); }
}

const childFrameOf = async (page: any) => (await page.locator("#frame").elementHandle()).contentFrame();
const waitFrameReady = async (page: any, sel: string) => {
  const fl = page.frameLocator("#frame");
  await fl.locator(sel).first().waitFor({ state: "visible", timeout: 10_000 });
  return fl;
};
const triggerOpen = (page: any, ev: Record<string, unknown>) =>
  page.evaluate((e: unknown) => (window as any).__DESKMATE_DEV_OPEN__(e), ev);

const fixture = JSON.parse(fs.readFileSync(path.join(root, "dev", "fixtures", "deskmate-repo.json"), "utf8"));
const firstChangedPath = fixture.git.status.files[0]?.path ?? "README.md";

// 1. 文件树视图：深浅 × (240×640, 600×200)
for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [[240, 640], [600, 200]] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?view=tree&theme=${theme}&auth=granted&embed=1`);
      await waitFrameReady(page, ".tree-row");
      // 模拟预览广播当前高亮文件，检验自动展开与高亮
      await page.evaluate((p: string) => {
        (window as any).__DESKMATE_DEV_BROADCAST__("active-file", {
          session: "chat-demo-1", project: "deskmate", path: p, source: "follow",
        });
      }, firstChangedPath);
      await page.waitForTimeout(260);
      // 核验无横向滚动条
      const cf = await childFrameOf(page);
      const hOverflow = await cf.evaluate(() => {
        const list = document.querySelector(".tree-list") as HTMLElement;
        return list.scrollWidth > list.clientWidth + 1;
      });
      if (hOverflow) throw new Error(`Tree horizontal overflow at ${width}x${height}`);
      await page.screenshot({ path: path.join(shotsDir, `tree-${theme}-${width}x${height}.png`) });
    }, { width, height });
  }
}

// 2. 预览视图：深浅 × (520×640, 340×640, 900×200)
for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [[520, 640], [340, 640], [900, 200]] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?view=preview&theme=${theme}&auth=granted&embed=1`);
      await waitFrameReady(page, ".state-card");
      // 520×640 展源码定位行；340×640 展 Markdown 渲染 + 窄顶栏折叠；900×200 展 Git Diff + 矮顶栏
      if (width === 340) {
        await triggerOpen(page, { target: { kind: "file", project: "deskmate", path: "docs/adr-022-打开中介与对话联动.md" }, source: "agent" });
        await waitFrameReady(page, ".md-doc");
      } else if (height === 200) {
        await triggerOpen(page, { target: { kind: "gitDiff", project: "deskmate", path: firstChangedPath }, source: "user" });
        await waitFrameReady(page, ".diff-row");
      } else {
        await triggerOpen(page, { target: { kind: "file", project: "deskmate", path: "server/src/plugins/plugin-workspace.ts", line: 35 }, source: "user" });
        await waitFrameReady(page, ".code-line");
      }
      await page.waitForTimeout(240);
      const cf = await childFrameOf(page);
      const barMetrics = await cf.evaluate(() => {
        const bar = document.querySelector(".preview-bar") as HTMLElement;
        const acts = document.querySelector(".view-bar-actions") as HTMLElement;
        return { h: Math.round(bar.getBoundingClientRect().height), overflow: acts.getBoundingClientRect().right > bar.getBoundingClientRect().right + 1 };
      });
      if (barMetrics.overflow) throw new Error(`Preview bar overflow at ${width}x${height}: ${JSON.stringify(barMetrics)}`);
      await page.screenshot({ path: path.join(shotsDir, `preview-${theme}-${width}x${height}.png`) });
    }, { width, height });
  }
}

// 3. Git 视图：深浅 × (1200×260, 1200×160, 420×640)
for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [[1200, 260], [1200, 160], [420, 640]] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?view=git&theme=${theme}&auth=granted&conflict=1&embed=1`);
      const fl = await waitFrameReady(page, ".change-row");
      if (width === 1200 && height === 260) {
        // 切到历史并选中第一条提交，展示三栏完整联动
        await fl.locator(".mid-seg .seg-btn").nth(1).click();
        await fl.locator(".commit-row").first().waitFor({ state: "visible", timeout: 5_000 });
        await fl.locator(".commit-row").first().click();
      }
      await page.waitForTimeout(240);
      await page.screenshot({ path: path.join(shotsDir, `git-${theme}-${width}x${height}.png`) });
    }, { width, height });
  }
}

// 4. 状态图：200+ 分支树（展开 / 全折叠 / 筛选中）、未授权、空态
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&auth=granted&branches=240&embed=1`);
  await waitFrameReady(page, ".ref-row");
  const cf = await childFrameOf(page);
  await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.expandRefs());
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-git-240refs-expanded.png") });

  await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.collapseRefs());
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-git-240refs-collapsed.png") });

  await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.setRefFilter("workbench"));
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-git-240refs-filtered.png") });
}, { width: 1200, height: 280 });

// 未授权（树 240×640 + Git 1200×160 横向紧凑）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=tree&theme=dark&auth=denied&embed=1`);
  await waitFrameReady(page, ".auth-card");
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-unauthorized-tree-240x640.png") });
}, { width: 240, height: 640 });

await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=light&auth=denied&embed=1`);
  await waitFrameReady(page, ".auth-card");
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-unauthorized-git-1200x160.png") });
}, { width: 1200, height: 160 });

// 空态（预览带最近文件 + 空项目树）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=preview&theme=dark&auth=granted&recent=1&embed=1`);
  await waitFrameReady(page, ".recent-item");
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-empty-preview-recent.png") });
}, { width: 480, height: 520 });

await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=tree&theme=light&auth=granted&project=empty-proj&embed=1`);
  await waitFrameReady(page, ".state-card");
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-empty-tree-240x640.png") });
}, { width: 240, height: 640 });

// 5. 压测 A：2000 条分支引用树滚动帧间隔
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&auth=granted&branches=2000&embed=1`);
  await waitFrameReady(page, ".ref-row");
  const cf = await childFrameOf(page);
  await cf.evaluate(() => {
    (window as any).__GIT_TEST_CTRL__.setRefFilter("task-"); // 展开全部 2000 条匹配分支进入虚拟列表滚动压测
  });
  await page.waitForTimeout(200);
  const bench = await cf.evaluate(async () => {
    const list = document.querySelector(".ref-tree-list") as HTMLElement;
    const deltas: number[] = [];
    const domCounts: number[] = [];
    let prev = performance.now();
    for (let f = 1; f <= 90; f++) {
      list.scrollTop = f * 24 * 12;
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const now = performance.now();
      deltas.push(now - prev);
      prev = now;
      domCounts.push(document.querySelectorAll(".ref-tree-list .ref-row").length);
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    const metrics = (window as any).__WORKSPACE_METRICS__();
    return {
      totalRows: metrics.refTotalRows,
      maxDom: Math.max(...domCounts),
      medianMs: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)),
      maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
      over20: deltas.filter((d) => d > 20).length,
    };
  });
  console.log(`2000-refs-scroll-bench: ${JSON.stringify(bench)}`);
  if (bench.totalRows < 2000 || bench.maxDom > 60) {
    throw new Error(`2000-refs DOM budget failed: ${JSON.stringify(bench)}`);
  }
}, { width: 1200, height: 320 });

// 6. 压测 B：5 万文件树滚动帧间隔
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=tree&theme=dark&auth=granted&project=stress-50k&embed=1`);
  await waitFrameReady(page, ".tree-row");
  await page.waitForTimeout(240);
  const cf = await childFrameOf(page);
  const bench = await cf.evaluate(async () => {
    const list = document.querySelector(".tree-list") as HTMLElement;
    const measureScroll = async (rowsPerFrame: number, totalFrames: number) => {
      const deltas: number[] = [];
      const domCounts: number[] = [];
      let prev = performance.now();
      for (let f = 1; f <= totalFrames; f++) {
        list.scrollTop = Math.min(50_000 * 24, f * rowsPerFrame * 24);
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        const now = performance.now();
        deltas.push(now - prev);
        prev = now;
        domCounts.push(document.querySelectorAll(".tree-list .tree-row").length);
      }
      const sorted = [...deltas].sort((a, b) => a - b);
      return {
        frames: deltas.length,
        maxDom: Math.max(...domCounts),
        medianMs: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)),
        maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
        over20: deltas.filter((d) => d > 20).length,
      };
    };
    const rapid = await measureScroll(12, 90);
    const jump = await measureScroll(260, 90);
    const metrics = (window as any).__WORKSPACE_METRICS__();
    return { totalRows: metrics.treeTotalRows, rapid, jump };
  });
  console.log(`50k-tree-scroll-bench: ${JSON.stringify(bench)}`);
  if (bench.totalRows !== 50_000 || bench.rapid.maxDom > 60 || bench.jump.maxDom > 60) {
    throw new Error(`50k DOM budget failed: ${JSON.stringify(bench)}`);
  }
}, { width: 280, height: 640 });

await browser.close();
server.close();

if (errors.length > 0) {
  console.error("Console/Page errors detected:\n" + errors.join("\n"));
  process.exit(1);
}

console.log(`Captured ${fs.readdirSync(shotsDir).length} screenshots in tmp/shots/ with 0 errors:`);
for (const f of fs.readdirSync(shotsDir).sort()) console.log("  " + f);
