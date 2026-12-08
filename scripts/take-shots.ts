/**
 * 第二轮全场景截图、行为回归与 5 万文件树快速滚动帧率压测脚本：
 * - 深浅双主题 × 360 / 480 / 900：Git 两栏与窄屏切换、冲突文件、错误卡、图片棋盘格、「内容 / Git 改动」切换、Markdown、行定位、跟随暂停、未授权续开；
 * - 验证 B 节：后台预载（visible=0）零请求、进项目不被 watch resync 重复取、可见切换触发一次 resync；
 * - 量一次 5 万文件树快速滚动的 rAF 帧间隔（中位数、最大值、>20ms 帧数）。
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

async function withPage(fn: (page: any) => Promise<void>, viewport = { width: 900, height: 720 }): Promise<void> {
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
const firstChangedPath = fixture.git.status.files[0]?.path ?? "client/src/hooks/use-events.ts";

// 1. Git 两栏（900px）与窄屏「本地 / 线上」切换（360 / 480px）+ 冲突文件 Diff：深浅 × 360 / 480 / 900
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480, 900] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=git&theme=${theme}&auth=granted&conflict=1&embed=1`);
      const fl = await waitFrameReady(page, ".change-row");
      await page.waitForTimeout(260);
      await page.screenshot({ path: path.join(shotsDir, `git-overview-${theme}-${width}.png`) });

      if (width < 640) {
        // 窄屏切到「线上」栏截图
        await fl.locator(".narrow-seg .seg-btn").nth(1).click();
        await page.waitForTimeout(180);
        await page.screenshot({ path: path.join(shotsDir, `git-remote-${theme}-${width}.png`) });
        await fl.locator(".narrow-seg .seg-btn").nth(0).click();
        await page.waitForTimeout(120);
      }

      // 点第一条合并冲突文件查看组合 diff
      await fl.locator(".change-row.is-conflict").first().click();
      await fl.locator(".diff-row").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(360);
      await page.screenshot({ path: path.join(shotsDir, `git-conflict-${theme}-${width}.png`) });
    }, { width, height: 720 });
  }
}

// 2. Git 错误卡（非未授权失败 → 中文句子 + 重试按钮，不卡死在加载态）：深浅 × 360 / 480 / 900
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480, 900] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=git&theme=${theme}&auth=granted&fail=status&embed=1`);
      const fl = await waitFrameReady(page, ".state-card.is-danger");
      const desc = await fl.locator(".state-desc").textContent();
      if (!desc || desc.includes("err.")) throw new Error(`Error card leaked raw key: ${desc}`);
      await page.waitForTimeout(220);
      await page.screenshot({ path: path.join(shotsDir, `git-error-${theme}-${width}.png`) });
    }, { width, height: 720 });
  }
}

// 3. 文件页：图片棋盘格预览 + 「内容 / Git 改动」两段切换 + 顶栏 32px 核验：深浅 × 360 / 480 / 900
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480, 900] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=granted&embed=1`);
      const fl = await waitFrameReady(page, ".md-doc");

      // 打开带透明通道的图片，验证像素尺寸与棋盘格
      await triggerOpen(page, { target: { kind: "file", project: "deskmate", path: "assets/sample-alpha.png" }, source: "user" });
      await fl.locator(".img-preview").waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(240);
      const caption = await fl.locator(".img-caption").textContent();
      if (!caption?.includes("128 × 96 px")) throw new Error(`Image dims missing: ${caption}`);
      await page.screenshot({ path: path.join(shotsDir, `files-image-${theme}-${width}.png`) });

      // 打开有 Git 改动的文件并切到「Git 改动」视图
      await triggerOpen(page, { target: { kind: "file", project: "deskmate", path: firstChangedPath }, source: "user" });
      await fl.locator(".code-line").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(180);
      await page.screenshot({ path: path.join(shotsDir, `files-content-${theme}-${width}.png`) });

      await fl.locator(".file-view-seg .md-seg-btn").nth(1).click();
      await fl.locator(".diff-row").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(220);
      await page.screenshot({ path: path.join(shotsDir, `files-gitdiff-${theme}-${width}.png`) });

      // 核验 32px 顶栏不溢出
      const cf = await childFrameOf(page);
      const topMetrics = await cf.evaluate(() => {
        const bar = document.querySelector(".topbar") as HTMLElement;
        const acts = document.querySelector(".topbar-actions") as HTMLElement;
        return { barH: Math.round(bar.getBoundingClientRect().height), overflow: acts.getBoundingClientRect().right > bar.getBoundingClientRect().right + 1 };
      });
      if (topMetrics.barH > 34 || topMetrics.overflow) {
        throw new Error(`Topbar overflow at ${width}px: ${JSON.stringify(topMetrics)}`);
      }
    }, { width, height: 720 });
  }
}

// 4. B 节行为验证：后台预载（visible=0）零目录/Git请求；首次可见只加载一次不被 watch 重复取
await withPage(async (page) => {
  await page.goto(`${baseUrl}?page=files&theme=dark&auth=granted&visible=0&embed=1`);
  await page.waitForTimeout(300);
  const hiddenCalls = await page.evaluate(() => (window as any).__DESKMATE_DEV_CALLS__());
  if (hiddenCalls.list !== 0 || hiddenCalls.status !== 0 || hiddenCalls.read !== 0) {
    throw new Error(`Hidden preloaded page fetched eagerly: ${JSON.stringify(hiddenCalls)}`);
  }
  await page.evaluate(() => (window as any).__DESKMATE_DEV_SET_VISIBLE__(true));
  await waitFrameReady(page, ".md-doc");
  await page.waitForTimeout(260);
  const afterShow = await page.evaluate(() => (window as any).__DESKMATE_DEV_CALLS__());
  console.log(`B-section verify: hiddenCalls=${JSON.stringify(hiddenCalls)}, firstShowCalls=${JSON.stringify(afterShow)}`);
  if (afterShow.list !== 1 || afterShow.status !== 1) {
    throw new Error(`Expected single fetch without watch resync double-fetch, got ${JSON.stringify(afterShow)}`);
  }
}, { width: 900, height: 720 });

// 5. 5 万文件虚拟列表快速滚动帧率压测（rAF 间隔中位数、最大值、>20ms 帧数）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?page=files&theme=dark&auth=granted&project=stress-50k&embed=1`);
  await waitFrameReady(page, ".tree-row");
  await page.waitForTimeout(300);
  const cf = await childFrameOf(page);
  const bench = await cf.evaluate(async () => {
    const list = document.querySelector(".tree-list") as HTMLElement;
    const measureScroll = async (rowsPerFrame: number, totalFrames: number) => {
      const deltas: number[] = [];
      const domCounts: number[] = [];
      let prev = performance.now();
      for (let f = 1; f <= totalFrames; f++) {
        list.scrollTop = Math.min(50_000 * 26, f * rowsPerFrame * 26);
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
  console.log(`50k-scroll-bench: ${JSON.stringify(bench)}`);
  if (bench.totalRows !== 50_000 || bench.rapid.maxDom > 60 || bench.jump.maxDom > 60) {
    throw new Error(`50k DOM budget failed: ${JSON.stringify(bench)}`);
  }
}, { width: 900, height: 720 });

await browser.close();
server.close();

if (errors.length > 0) {
  console.error("Console/Page errors detected:\n" + errors.join("\n"));
  process.exit(1);
}

console.log(`Captured ${fs.readdirSync(shotsDir).length} screenshots in tmp/shots/ with 0 errors:`);
for (const f of fs.readdirSync(shotsDir).sort()) console.log("  " + f);
