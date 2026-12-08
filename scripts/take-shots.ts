/**
 * 本地截图与 5 万文件虚拟列表实测脚本：
 * 启动临时静态服务器加载 dev/preview.html，通过 Playwright Chromium 截取深浅双主题页面至 tmp/shots/，
 * 并实测 5 万文件时的同屏 DOM 行数与零控制台报错。
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const shotsDir = path.join(root, "tmp", "shots");
fs.mkdirSync(shotsDir, { recursive: true });

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
  const full = path.resolve(root, `.${urlPath}`);
  if (!full.startsWith(root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
const port = typeof addr === "object" && addr ? addr.port : 0;
const baseUrl = `http://127.0.0.1:${port}/dev/preview.html`;

// 加载已安装的 Playwright
const pwCandidates = [
  path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "playwright", "index.mjs"),
  "/Users/luca/.nvm/versions/node/v25.6.1/lib/node_modules/playwright/index.mjs",
];
let pwPath = pwCandidates.find((p) => fs.existsSync(p));
if (!pwPath) {
  server.close();
  throw new Error("未找到 Playwright 模块");
}
const { chromium } = (await import(pathToFileURL(pwPath).href)) as {
  chromium: {
    launch(opts?: Record<string, unknown>): Promise<{
      newContext(opts?: Record<string, unknown>): Promise<{
        newPage(): Promise<any>;
        close(): Promise<void>;
      }>;
      close(): Promise<void>;
    }>;
  };
};

const browser = await chromium.launch({ headless: true });
const errors: string[] = [];

async function withPage(fn: (page: any) => Promise<void>, viewport = { width: 1120, height: 720 }): Promise<void> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (e: Error) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (msg: any) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  try {
    await fn(page);
  } finally {
    await context.close();
  }
}

async function waitFrameReady(page: any, selector: string): Promise<any> {
  const frameLocator = page.frameLocator("#frame");
  await frameLocator.locator(selector).first().waitFor({ state: "visible", timeout: 10_000 });
  return frameLocator;
}

// 1. 深浅两主题：文件页（展开目录 + git 着色 + 折叠目录脏点 + TypeScript 代码高亮 + 多段面包屑）
for (const theme of ["dark", "light"] as const) {
  await withPage(async (page) => {
    await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=granted&embed=1`);
    const fl = await waitFrameReady(page, ".tree-row");
    // 展开 client -> src -> api 并滚动到 workspace.ts（含 git M 着色 + 兄弟 components 目录折叠脏点）
    for (const label of ["client", "src", "api"]) {
      const target = fl.locator(".tree-row .tree-name", { hasText: new RegExp(`^${label.replace(".", "\\.")}$`) }).first();
      if ((await target.count()) > 0) {
        await target.click();
        await page.waitForTimeout(180);
      }
    }
    const iframeEl = await page.locator("#frame").elementHandle();
    const childFrame = await iframeEl.contentFrame();
    await childFrame.evaluate(() => {
      const list = document.querySelector(".tree-list") as HTMLElement | null;
      if (list) list.scrollTop = 260;
    });
    await page.waitForTimeout(180);
    const wsTarget = fl.locator(".tree-row .tree-name", { hasText: /^workspace\.ts$/ }).first();
    if ((await wsTarget.count()) > 0) {
      await wsTarget.click();
      await page.waitForTimeout(220);
    }
    await fl.locator(".code-line").first().waitFor({ state: "visible", timeout: 5_000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(shotsDir, `files-${theme}.png`) });
  });
}

// 2. 深浅两主题：Git 页（改动列表 + 行内 diff + 分支上游）
for (const theme of ["dark", "light"] as const) {
  await withPage(async (page) => {
    await page.goto(`${baseUrl}?page=git&theme=${theme}&auth=granted&embed=1`);
    const fl = await waitFrameReady(page, ".change-row");
    await fl.locator(".diff-row").first().waitFor({ state: "visible", timeout: 5_000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(shotsDir, `git-${theme}.png`) });

    // 再切到历史页签并点第一条提交，截取历史视图
    await fl.locator(".seg-btn", { hasText: "历史" }).click();
    await fl.locator(".commit-row").first().waitFor({ state: "visible", timeout: 5_000 });
    await fl.locator(".commit-row").first().click();
    await page.waitForTimeout(220);
    await page.screenshot({ path: path.join(shotsDir, `git-history-${theme}.png`) });
  });
}

// 3. 深浅两主题：未授权状态
for (const theme of ["dark", "light"] as const) {
  await withPage(async (page) => {
    await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=denied&embed=1`);
    await waitFrameReady(page, ".auth-card");
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotsDir, `unauth-${theme}.png`) });
  });
}

// 4. 5 万文件虚拟列表实测（同屏 DOM 行数 <= 60）
let stressTopDom = 0;
let stressMidDom = 0;
let stressTotal = 0;
await withPage(async (page) => {
  await page.goto(`${baseUrl}?page=files&theme=dark&auth=granted&project=stress-50k&embed=1`);
  const fl = await waitFrameReady(page, ".tree-row");
  await page.waitForTimeout(350);

  const iframeEl = await page.locator("#frame").elementHandle();
  const childFrame = await iframeEl.contentFrame();

  const mTop = await childFrame.evaluate(() => {
    const fn = (window as any).__WORKSPACE_METRICS__;
    const domCount = document.querySelectorAll(".tree-list .tree-row").length;
    return { ...(fn ? fn() : {}), domCount };
  });
  stressTotal = mTop.treeTotalRows;
  stressTopDom = mTop.domCount;

  // 滚动到第 25,000 行附近再量一次
  const mMid = await childFrame.evaluate(async () => {
    const list = document.querySelector(".tree-list") as HTMLElement;
    list.scrollTop = 25_000 * 26;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const domCount = document.querySelectorAll(".tree-list .tree-row").length;
    const firstText = document.querySelector(".tree-list .tree-row .tree-name")?.textContent ?? "";
    return { domCount, firstText };
  });
  stressMidDom = mMid.domCount;
  console.log(
    `50k-file stress check: totalRows=${stressTotal}, topDOM=${stressTopDom}, midDOM=${stressMidDom} (firstVisible=${mMid.firstText})`,
  );
  if (stressTotal !== 50_000 || stressTopDom > 60 || stressMidDom > 60) {
    throw new Error(`50k budget failed: total=${stressTotal}, top=${stressTopDom}, mid=${stressMidDom}`);
  }
}, { width: 1120, height: 720 });

await browser.close();
server.close();

if (errors.length > 0) {
  console.error("Console/Page errors detected:\n" + errors.join("\n"));
  process.exit(1);
}

console.log("Captured screenshots in tmp/shots/ with 0 errors:");
for (const f of fs.readdirSync(shotsDir).sort()) {
  console.log("  " + f);
}
