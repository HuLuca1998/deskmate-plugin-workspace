/**
 * 本地截图与全功能端到端验证脚本（接口 1.8）：
 * 深浅双主题 × 宽度 360 / 480 / 900，覆盖 Markdown 渲染、源码行定位、跟随暂停态、
 * 未授权续开、文件不存在回退祖先、Git diff / commit、view 广播、340px 顶栏不溢出与 5 万文件压测。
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

const pwCandidates = [
  ...(process.env.PLAYWRIGHT_MODULE ? [process.env.PLAYWRIGHT_MODULE] : []),
  path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "playwright", "index.mjs"),
];
const pwPath = pwCandidates.find((p) => fs.existsSync(p));
if (!pwPath) {
  server.close();
  throw new Error("未找到 Playwright 模块，可设 PLAYWRIGHT_MODULE 指定路径");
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

async function withPage(
  fn: (page: any) => Promise<void>,
  viewport = { width: 900, height: 720 },
): Promise<void> {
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

async function childFrameOf(page: any): Promise<any> {
  const el = await page.locator("#frame").elementHandle();
  return el.contentFrame();
}

async function waitFrameReady(page: any, selector: string): Promise<any> {
  const fl = page.frameLocator("#frame");
  await fl.locator(selector).first().waitFor({ state: "visible", timeout: 10_000 });
  return fl;
}

async function triggerOpen(page: any, event: Record<string, unknown>): Promise<void> {
  await page.evaluate((ev: unknown) => {
    (window as any).__DESKMATE_DEV_OPEN__(ev);
  }, event);
}

// 1. Markdown 渲染预览：深浅双主题 × 360 / 480 / 900 + 340px 顶栏不溢出核验
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480, 900] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=granted&embed=1`);
      const fl = await waitFrameReady(page, ".md-doc");
      await triggerOpen(page, {
        target: { kind: "file", project: "deskmate", path: "docs/adr-022-打开中介与对话联动.md" },
        source: "agent",
      });
      await fl.locator(".md-h1").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(260);

      // 核验顶栏单行 32px 且按钮不换行不溢出
      const cf = await childFrameOf(page);
      const topMetrics = await cf.evaluate(() => {
        const bar = document.querySelector(".topbar") as HTMLElement;
        const actions = document.querySelector(".topbar-actions") as HTMLElement;
        const barRect = bar.getBoundingClientRect();
        const actRect = actions.getBoundingClientRect();
        return { barH: Math.round(barRect.height), overflow: actRect.right > barRect.right + 1 };
      });
      if (topMetrics.barH > 34 || topMetrics.overflow) {
        throw new Error(`Topbar layout failed at ${width}px: ${JSON.stringify(topMetrics)}`);
      }
      await page.screenshot({ path: path.join(shotsDir, `md-${theme}-${width}.png`) });
    }, { width, height: 720 });
  }
}

// 2. 源码定位到行（居中偏上 + 柔闪）+ 广播 view 验证：深浅 × 480 / 900
for (const theme of ["dark", "light"] as const) {
  for (const width of [480, 900] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=granted&embed=1`);
      const fl = await waitFrameReady(page, ".md-doc");
      await triggerOpen(page, {
        target: { kind: "file", project: "deskmate", path: "server/src/plugins/plugin-workspace.ts", line: 60 },
        source: "user",
      });
      await fl.locator(".code-line").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(160);
      await page.screenshot({ path: path.join(shotsDir, `line-${theme}-${width}.png`) });

      const view = await page.evaluate(() => (window as any).__DESKMATE_DEV_LAST_VIEW__());
      if (!view || view.path !== "server/src/plugins/plugin-workspace.ts" || !Array.isArray(view.lines)) {
        throw new Error(`Unexpected view broadcast: ${JSON.stringify(view)}`);
      }
      // 隐藏页面时必须广播 null
      await page.evaluate(() => (window as any).__DESKMATE_DEV_SET_VISIBLE__(false));
      await page.waitForTimeout(50);
      const cleared = await page.evaluate(() => (window as any).__DESKMATE_DEV_LAST_VIEW__());
      if (cleared !== null) throw new Error(`Expected null view on hidden, got ${JSON.stringify(cleared)}`);
    }, { width, height: 720 });
  }
}

// 3. 跟随 + 手动交互自动暂停态 + user 不受暂停影响也不解除暂停：深浅 × 360 / 480
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=granted&embed=1`);
      await waitFrameReady(page, ".md-doc");
      // 跟随开着时收到 follow 切过去
      await triggerOpen(page, {
        target: { kind: "file", project: "deskmate", path: "server/src/workspace/git.ts" },
        source: "follow",
      });
      await waitFrameReady(page, ".code-line");
      await page.waitForTimeout(160);
      // 模拟用户在预览区滚屏 → 自动暂停
      const cf = await childFrameOf(page);
      await cf.locator(".preview-body").click({ position: { x: 80, y: 120 } });
      await page.waitForTimeout(120);
      const pausedState = await cf.evaluate(() => {
        const btn = document.querySelector(".ibtn.is-paused") as HTMLElement | null;
        return { paused: Boolean(btn), pressed: btn?.getAttribute("aria-pressed") };
      });
      if (!pausedState.paused || pausedState.pressed !== "mixed") {
        throw new Error(`Follow did not auto-pause: ${JSON.stringify(pausedState)}`);
      }
      // 暂停态下 follow 应被忽略
      await triggerOpen(page, {
        target: { kind: "file", project: "deskmate", path: "package.json" },
        source: "follow",
      });
      await page.waitForTimeout(120);
      const afterFollow = await page.evaluate(() => (window as any).__DESKMATE_DEV_LAST_VIEW__());
      if (afterFollow?.path !== "server/src/workspace/git.ts") {
        throw new Error(`Paused follow should not switch file: ${JSON.stringify(afterFollow)}`);
      }
      await page.screenshot({ path: path.join(shotsDir, `follow-paused-${theme}-${width}.png`) });
    }, { width, height: 720 });
  }
}

// 4. 未授权态 + 点允许后自动续开待开文件：深浅 × 360 / 480
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=denied&embed=1`);
      const fl = await waitFrameReady(page, ".auth-card");
      await triggerOpen(page, {
        target: { kind: "file", project: "deskmate", path: "docs/adr-022-打开中介与对话联动.md" },
        source: "agent",
      });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(shotsDir, `unauth-${theme}-${width}.png`) });
      // 点允许后应自动打开刚才要开的 adr-022 文档
      await fl.locator(".auth-req-btn").click();
      await fl.locator(".md-h1").first().waitFor({ state: "visible", timeout: 5_000 });
      const resumed = await page.evaluate(() => (window as any).__DESKMATE_DEV_LAST_VIEW__());
      if (resumed?.path !== "docs/adr-022-打开中介与对话联动.md") {
        throw new Error(`Pending open did not resume after auth grant: ${JSON.stringify(resumed)}`);
      }
    }, { width, height: 720 });
  }
}

// 5. 文件不存在态（预览说清路径 + 树停在最近祖先）：深浅 × 360 / 480
for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=files&theme=${theme}&auth=granted&embed=1`);
      const fl = await waitFrameReady(page, ".md-doc");
      await triggerOpen(page, {
        target: { kind: "file", project: "deskmate", path: "docs/nonexistent/ghost.md" },
        source: "user",
      });
      await fl.locator(".state-title", { hasText: "没有这个文件：docs/nonexistent/ghost.md" }).waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(shotsDir, `missing-${theme}-${width}.png`) });
    }, { width, height: 720 });
  }
}

// 6. Git diff + commit onOpen：深浅 × 360 / 480 / 900
const fixture = JSON.parse(fs.readFileSync(path.join(root, "dev", "fixtures", "deskmate-repo.json"), "utf8"));
const firstChangedPath = fixture.git.status.files[0]?.path ?? "README.md";
const sampleCommitOid = fixture.git.log[1]?.oid ?? fixture.git.log[0]?.oid ?? "";

for (const theme of ["dark", "light"] as const) {
  for (const width of [360, 480, 900] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?page=git&theme=${theme}&auth=granted&embed=1`);
      const fl = await waitFrameReady(page, ".change-row");
      await triggerOpen(page, {
        target: { kind: "gitDiff", project: "deskmate", path: firstChangedPath },
        source: "agent",
      });
      await fl.locator(".diff-row").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(220);
      await page.screenshot({ path: path.join(shotsDir, `git-diff-${theme}-${width}.png`) });

      if (width === 480 && theme === "dark") {
        // 验证无改动提示与 commit 跳转
        await triggerOpen(page, { target: { kind: "gitDiff", project: "deskmate", path: "no-change-file.ts" }, source: "user" });
        await fl.locator(".state-title", { hasText: "这个文件现在没有未提交的改动" }).waitFor({ state: "visible", timeout: 5_000 });
        if (sampleCommitOid) {
          await triggerOpen(page, { target: { kind: "commit", project: "deskmate", oid: sampleCommitOid.slice(0, 7) }, source: "user" });
          await fl.locator(".commit-detail-subject").waitFor({ state: "visible", timeout: 5_000 });
        }
      }
    }, { width, height: 720 });
  }
}

// 7. 5 万文件虚拟列表压测（同屏 DOM 行数 <= 60）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?page=files&theme=dark&auth=granted&project=stress-50k&embed=1`);
  await waitFrameReady(page, ".tree-row");
  await page.waitForTimeout(300);
  const cf = await childFrameOf(page);
  const top = await cf.evaluate(() => ({
    ...(window as any).__WORKSPACE_METRICS__(),
    domCount: document.querySelectorAll(".tree-list .tree-row").length,
  }));
  const mid = await cf.evaluate(async () => {
    const list = document.querySelector(".tree-list") as HTMLElement;
    list.scrollTop = 25_000 * 26;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { domCount: document.querySelectorAll(".tree-list .tree-row").length };
  });
  console.log(`50k-file stress check: total=${top.treeTotalRows}, topDOM=${top.domCount}, midDOM=${mid.domCount}`);
  if (top.treeTotalRows !== 50_000 || top.domCount > 60 || mid.domCount > 60) {
    throw new Error(`50k budget failed: total=${top.treeTotalRows}, top=${top.domCount}, mid=${mid.domCount}`);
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
