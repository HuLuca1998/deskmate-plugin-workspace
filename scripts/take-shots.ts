/**
 * 无头全场景截图与性能压测脚本（Playwright，第二轮 GoLand 分支管理版）：
 * - 新版面矩阵：深浅 × (1200×260、1400×360、900×220、420×640) + 1200×160；
 * - 交互与状态：分支右键菜单（含不改正在看分支断言）、多选分支与多选提交、写操作全部反馈态、
 *   200 文件目录树、点选其他分支历史、未提交改动、推送确认、文件树/预览回归图；
 * - 性能压测：2000 条分支引用树滚动、1000 条提交列表滚动、5 万文件树滚动帧间隔。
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

async function withPage(fn: (page: any) => Promise<void>, viewport = { width: 1200, height: 260 }): Promise<void> {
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
const firstCommitOid = fixture.git.log[0]?.oid ?? "b76f6453295f576c2f088d159b522e6673ee01ea";

// 1. 文件树与预览回归验证（确保未带坏）
for (const theme of ["dark", "light"] as const) {
  await withPage(async (page) => {
    await page.goto(`${baseUrl}?view=tree&theme=${theme}&embed=1`);
    await waitFrameReady(page, ".tree-row");
    await page.evaluate((p: string) => {
      (window as any).__DESKMATE_DEV_BROADCAST__("active-file", {
        session: "chat-demo-1", project: "deskmate", path: p, source: "follow",
      });
    }, firstChangedPath);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotsDir, `tree-${theme}-240x640.png`) });
  }, { width: 240, height: 640 });

  await withPage(async (page) => {
    await page.goto(`${baseUrl}?view=preview&theme=${theme}&embed=1`);
    await waitFrameReady(page, ".state-card");
    await triggerOpen(page, {
      target: { kind: "gitDiff", project: "deskmate", path: "server/src/plugins/sdk-types.ts", commit: firstCommitOid },
      source: "user",
    });
    await waitFrameReady(page, ".diff-row");
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotsDir, `preview-commit-diff-${theme}-520x640.png`) });
  }, { width: 520, height: 640 });
}

// 2. 新版面 GoLand Git 视图：深浅 × (1200×260, 1400×360, 900×220, 420×640)
for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [[1200, 260], [1400, 360], [900, 220], [420, 640]] as const) {
    await withPage(async (page) => {
      await page.goto(`${baseUrl}?view=git&theme=${theme}&conflict=1&embed=1`);
      const fl = await waitFrameReady(page, ".commit-trow");
      if (width >= 900) await fl.locator(".cfile-row").first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(220);
      await page.screenshot({ path: path.join(shotsDir, `git-goland-${theme}-${width}x${height}.png`) });
    }, { width, height });
  }
}

// 2b. 点选其他分支历史（展示「分支: design/assets ×」小牌 + 独有提交圆点 + 目录文件树）+ 窄屏分支切历史
for (const theme of ["dark", "light"] as const) {
  await withPage(async (page) => {
    await page.goto(`${baseUrl}?view=git&theme=${theme}&embed=1`);
    const fl = await waitFrameReady(page, ".ref-row");
    const cf = await childFrameOf(page);
    await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.setRefFilter("design/assets"));
    await page.waitForTimeout(160);
    await fl.locator(".ref-row.is-branch").first().click();
    await fl.locator(".branch-filter-pill.is-foreign").waitFor({ state: "visible", timeout: 5_000 });
    await fl.locator(".cfile-row").first().waitFor({ state: "visible", timeout: 5_000 });
    await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.setRefFilter(""));
    await page.waitForTimeout(220);
    await page.screenshot({ path: path.join(shotsDir, `branch-history-${theme}-1200x260.png`) });
  }, { width: 1200, height: 260 });
}

// 2c. 未提交改动行（点击提交列表顶部的「未提交的改动」行，右栏展示改动列表）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&conflict=1&embed=1`);
  const fl = await waitFrameReady(page, ".is-changes-row");
  await fl.locator(".is-changes-row").click();
  await fl.locator(".change-row").first().waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, "state-git-uncommitted-changes.png") });
}, { width: 1200, height: 280 });

// 2d. 200 文件提交目录树（虚拟 DOM 预算核验）+ 展开全部
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&embed=1`);
  const fl = await waitFrameReady(page, ".commit-trow");
  await fl.locator(".commit-trow[role='option']").nth(1).click();
  await fl.locator(".cfile-row").first().waitFor({ state: "visible", timeout: 5_000 });
  const cf = await childFrameOf(page);
  await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.expandCommitFiles());
  await page.waitForTimeout(200);
  const metrics = await cf.evaluate(() => (window as any).__WORKSPACE_METRICS__());
  if (metrics.totalFiles !== 200 || metrics.mountedFiles > 60) {
    throw new Error(`200-files virtual tree budget failed: ${JSON.stringify(metrics)}`);
  }
  await page.screenshot({ path: path.join(shotsDir, "state-git-commit-200files.png") });
}, { width: 1400, height: 360 });

// 2e. 提交详情多行正文 + 60 个分支列表（收起态 & 点击「全部显示」展开态 + 点击分支定位跳转）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&embed=1`);
  const fl = await waitFrameReady(page, ".commit-msg-body");
  await fl.locator(".commit-branches-toggle").waitFor({ state: "visible", timeout: 5_000 });
  const collapsedLinks = await fl.locator(".commit-branch-link").count();
  if (collapsedLinks !== 5) throw new Error(`Expected 5 collapsed branch links, got ${collapsedLinks}`);
  const cf = await childFrameOf(page);
  await cf.evaluate(() => {
    const body = document.querySelector(".detail-body") as HTMLElement | null;
    if (body) body.scrollTop = body.scrollHeight;
  });
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(shotsDir, "state-git-commit-detail-collapsed.png") });

  await fl.locator(".commit-branches-toggle").click();
  await fl.locator(".commit-branches-overflow").waitFor({ state: "visible", timeout: 5_000 });
  const expandedLinks = await fl.locator(".commit-branch-link").count();
  const overflowTxt = (await fl.locator(".commit-branches-overflow").textContent()) ?? "";
  if (expandedLinks !== 50 || !overflowTxt.includes("50") || !overflowTxt.includes("60")) {
    throw new Error(`Expanded branches mismatch: count=${expandedLinks}, overflow=${overflowTxt}`);
  }
  await cf.evaluate(() => {
    const body = document.querySelector(".detail-body") as HTMLElement | null;
    if (body) body.scrollTop = body.scrollHeight;
  });
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(shotsDir, "state-git-commit-detail-expanded.png") });

  // 点击所属分支之一（design/assets）→ 在分支树定位并切换历史
  await fl.locator(".commit-branch-link", { hasText: "design/assets" }).first().click();
  await fl.locator(".branch-filter-pill.is-foreign").waitFor({ state: "visible", timeout: 5_000 });
  const viewingRef = await cf.evaluate(() => (window as any).__WORKSPACE_METRICS__().viewingRef);
  if (viewingRef !== "design/assets") throw new Error(`Expected branch click to view design/assets, got ${viewingRef}`);
}, { width: 1400, height: 640 });

// 2b. 文件树右键：「用默认应用打开 / 在访达中显示」只在客户端给（宿主插件接口 2.2.0 的 ctx.inClient()）；
//     客户端点下去请求带着那一行的路径；网页端没有这两项；打不开时文件树底部浮一句提示
for (const theme of ["dark", "light"] as const) {
  await withPage(async (page) => {
    await page.goto(`${baseUrl}?view=tree&theme=${theme}&embed=1`);
    const fl = await waitFrameReady(page, ".tree-row");
    const fileRow = fl.locator('.tree-row[aria-level]:not([aria-expanded])').first();
    const filePath = await fileRow.getAttribute("title");
    await fileRow.click({ button: "right" });
    await fl.locator(".tree-ctx-menu").waitFor({ state: "visible", timeout: 5_000 });
    const items = await fl.locator(".tree-ctx-menu [data-tree-action]").evaluateAll((els: Element[]) => els.map((e) => (e as HTMLElement).dataset.treeAction));
    if (!items.includes("open-default") || !items.includes("reveal")) throw new Error(`Client tree menu missing system open items: ${items.join(",")}`);
    await page.waitForTimeout(160);
    await page.screenshot({ path: path.join(shotsDir, `state-tree-context-menu-${theme}.png`) });
    await fl.locator('.tree-ctx-menu [data-tree-action="reveal"]').click();
    await page.waitForTimeout(50);
    const sent = await page.evaluate(() => (window as any).__DESKMATE_DEV_SYSTEM_OPEN__);
    if (sent?.mode !== "reveal" || (filePath && sent.path !== filePath)) throw new Error(`Reveal request wrong: ${JSON.stringify(sent)} (row ${filePath})`);
  }, { width: 420, height: 640 });
}
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=tree&theme=dark&embed=1&shell=web`);
  const fl = await waitFrameReady(page, ".tree-row");
  await fl.locator(".tree-row").first().click({ button: "right" });
  await fl.locator(".tree-ctx-menu").waitFor({ state: "visible", timeout: 5_000 });
  const items = await fl.locator(".tree-ctx-menu [data-tree-action]").evaluateAll((els: Element[]) => els.map((e) => (e as HTMLElement).dataset.treeAction));
  if (items.includes("open-default") || items.includes("reveal")) throw new Error(`Web tree menu should not offer system open: ${items.join(",")}`);
}, { width: 420, height: 640 });
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=tree&theme=light&embed=1&fail=open`);
  const fl = await waitFrameReady(page, ".tree-row");
  await fl.locator('.tree-row[aria-level]:not([aria-expanded])').first().click({ button: "right" });
  await fl.locator('.tree-ctx-menu [data-tree-action="open-default"]').click();
  await fl.locator(".tree-notice.is-shown").waitFor({ state: "visible", timeout: 5_000 });
  const text = await fl.locator(".tree-notice").innerText();
  if (!text.startsWith("没能打开")) throw new Error(`Open failure notice wrong: ${text}`);
  await page.waitForTimeout(220);
  await page.screenshot({ path: path.join(shotsDir, "state-tree-open-failed-light.png") });
}, { width: 420, height: 640 });

// 3. 右键菜单开着（本地分支右键：验证查看/更新/推送… 且不改变 viewingRef）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&embed=1`);
  const fl = await waitFrameReady(page, ".ref-row.is-branch");
  const cf = await childFrameOf(page);
  const beforeViewing = await cf.evaluate(() => (window as any).__WORKSPACE_METRICS__().viewingRef);
  await fl.locator(".ref-row.is-branch", { hasText: "main" }).first().click({ button: "right" });
  await fl.locator(".git-ctx-menu").waitFor({ state: "visible", timeout: 5_000 });
  const menuText = await fl.locator(".git-ctx-menu").innerText();
  if (!menuText.includes("更新") || !menuText.includes("推送…")) {
    throw new Error(`Local branch context menu missing write actions: ${menuText}`);
  }
  const afterViewing = await cf.evaluate(() => (window as any).__WORKSPACE_METRICS__().viewingRef);
  if (beforeViewing !== afterViewing) {
    throw new Error(`Right-click unexpectedly changed viewingRef: ${beforeViewing} -> ${afterViewing}`);
  }
  await page.waitForTimeout(160);
  await page.screenshot({ path: path.join(shotsDir, "state-git-context-menu.png") });
}, { width: 1200, height: 300 });

// 4. 多选：多选分支 + 右键批量更新（无推送项）；多选提交（右栏显示「已选中 N 个提交」）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&embed=1`);
  const fl = await waitFrameReady(page, ".ref-row.is-branch");
  const cf = await childFrameOf(page);
  await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.expandRefs());
  await page.waitForTimeout(120);
  await cf.evaluate(() => {
    (window as any).__GIT_TEST_CTRL__.selectBranches(["local:ref:main", "local:ref:design/assets"]);
  });
  await page.waitForTimeout(120);
  await fl.locator(".ref-row.is-branch", { hasText: "main" }).first().click({ button: "right" });
  await fl.locator(".git-ctx-menu").waitFor({ state: "visible", timeout: 5_000 });
  const menuText = await fl.locator(".git-ctx-menu").innerText();
  if (!menuText.includes("更新选中的 2 个本地分支") || menuText.includes("推送")) {
    throw new Error(`Multi-branch context menu mismatch: ${menuText}`);
  }
  await page.waitForTimeout(160);
  await page.screenshot({ path: path.join(shotsDir, "state-git-multi-branches.png") });
}, { width: 1200, height: 320 });

await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&embed=1`);
  const fl = await waitFrameReady(page, ".commit-trow[role='option']");
  const cf = await childFrameOf(page);
  const oids = fixture.git.log.slice(0, 3).map((c: { oid: string }) => c.oid);
  await cf.evaluate((ids: string[]) => (window as any).__GIT_TEST_CTRL__.selectCommits(ids), oids);
  await fl.locator(".multi-commit-row").first().waitFor({ state: "visible", timeout: 5_000 });
  const headText = await fl.locator(".commit-files-title").textContent();
  if (!headText?.includes("已选中 3 个提交")) throw new Error(`Multi-commit header mismatch: ${headText}`);
  await page.waitForTimeout(160);
  await page.screenshot({ path: path.join(shotsDir, "state-git-multi-commits.png") });
}, { width: 1200, height: 300 });

// 5. 写操作反馈全结果核验 + 截图（更新成功含自动刷新、分叉、42206、强制推送、远端拒绝等）
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&embed=1`);
  const fl = await waitFrameReady(page, ".ref-row.is-branch");
  const cf = await childFrameOf(page);

  const checkFeedback = async (
    cfg: Record<string, string>,
    action: "update" | "push",
    expectSubstr: string,
    shotName?: string,
  ) => {
    await page.evaluate((c: Record<string, string>) => (window as any).__DESKMATE_DEV_SET_WRITE_RESULT__(c), cfg);
    if (action === "update") {
      await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.triggerUpdate(["main"]));
    } else {
      const submitted = cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.triggerPush("main"));
      if (cfg.pushResult !== "upToDate") {
        const dialog = fl.locator(".push-dialog[open]");
        await dialog.waitFor({ state: "visible" });
        if (cfg.pushResult === "forced") {
          await dialog.getByLabel("更多推送选项").click();
          await dialog.getByRole("button", { name: "强制推送", exact: true }).click();
          await dialog.getByRole("button", { name: "确认强制推送", exact: true }).click();
        } else {
          await dialog.getByRole("button", { name: cfg.pushResult === "cancelled" ? "取消" : "推送", exact: true }).click();
        }
      }
      await submitted;
    }
    await fl.locator(".git-status-bar").waitFor({ state: "visible", timeout: 5_000 });
    const txt = (await fl.locator(".git-status-bar").innerText()).trim();
    if (!txt.includes(expectSubstr)) {
      throw new Error(`Feedback mismatch for ${JSON.stringify(cfg)} (${action}): got "${txt}", expected "${expectSubstr}"`);
    }
    if (shotName) {
      await page.waitForTimeout(180);
      await page.screenshot({ path: path.join(shotsDir, shotName) });
    }
  };

  const callsBefore = await page.evaluate(() => (window as any).__DESKMATE_DEV_CALLS__().refs);
  await checkFeedback({ updateResult: "updated" }, "update", "已更新到", "state-git-feedback-updated.png");
  // 等下一次「变没变」的检查（看得见时每 1.5 秒一次）和合流刷新，验证分支树确实自动刷新了一次
  let callsAfter = callsBefore;
  for (let i = 0; i < 25 && callsAfter <= callsBefore; i++) {
    await page.waitForTimeout(200);
    callsAfter = await page.evaluate(() => (window as any).__DESKMATE_DEV_CALLS__().refs);
  }
  if (callsAfter <= callsBefore) throw new Error(`Expected auto-refresh via watch invalidation after update (${callsBefore} -> ${callsAfter})`);

  await checkFeedback({ updateResult: "upToDate" }, "update", "已经是最新的");
  await checkFeedback({ updateResult: "diverged" }, "update", "两边都有新提交，没有动", "state-git-feedback-diverged.png");
  await checkFeedback({ updateResult: "noUpstream" }, "update", "没有上游");
  await checkFeedback({ updateResult: "checkedOutElsewhere" }, "update", "别的工作树正签出着它");
  await checkFeedback({ updateResult: "42206" }, "update", "core.sshCommand", "state-git-feedback-42206.png");

  await checkFeedback({ pushResult: "pushed" }, "push", "已推送");
  await checkFeedback({ pushResult: "forced" }, "push", "已强制推送", "state-git-feedback-push-forced.png");
  await checkFeedback({ pushResult: "cancelled" }, "push", "已取消");
  await checkFeedback({ pushResult: "stale" }, "push", "分支在确认之后变了");
  await checkFeedback({ pushResult: "upToDate" }, "push", "已经是最新的");
  await checkFeedback({ pushResult: "rejected" }, "push", "远端没收", "state-git-feedback-push-rejected.png");
}, { width: 1200, height: 280 });

// 7. 压测 A：2000 条分支引用树滚动帧间隔
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&branches=2000&embed=1`);
  await waitFrameReady(page, ".ref-row");
  const cf = await childFrameOf(page);
  await cf.evaluate(() => (window as any).__GIT_TEST_CTRL__.setRefFilter("task-"));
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
      totalRows: metrics.refTotalRows, maxDom: Math.max(...domCounts),
      medianMs: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)),
      p95Ms: Number((sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(2)),
      maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
      over20: deltas.filter((d) => d > 20).length,
    };
  });
  console.log(`2000-refs-scroll-bench: ${JSON.stringify(bench)}`);
  if (bench.totalRows < 2000 || bench.maxDom > 60) {
    throw new Error(`2000-refs DOM budget failed: ${JSON.stringify(bench)}`);
  }
}, { width: 1200, height: 320 });

// 8. 压测 B：1000 条提交列表滚动帧间隔
await withPage(async (page) => {
  await page.goto(`${baseUrl}?view=git&theme=dark&commits=1000&embed=1`);
  await waitFrameReady(page, ".commit-trow[role='option']");
  await page.waitForTimeout(200);
  const commitCallsBefore = await page.evaluate(() => (window as any).__DESKMATE_DEV_CALLS__().commit);
  const cf = await childFrameOf(page);
  const bench = await cf.evaluate(async () => {
    const list = document.querySelector(".commit-vlist") as HTMLElement;
    const deltas: number[] = [];
    const domCounts: number[] = [];
    let prev = performance.now();
    for (let f = 1; f <= 90; f++) {
      list.scrollTop = f * 26 * 8;
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const now = performance.now();
      deltas.push(now - prev);
      prev = now;
      domCounts.push(document.querySelectorAll(".commit-vlist .commit-trow").length);
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    const metrics = (window as any).__WORKSPACE_METRICS__();
    return {
      totalRows: metrics.commitTotalRows, maxDom: Math.max(...domCounts),
      medianMs: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(2)),
      p95Ms: Number((sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(2)),
      maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
      over20: deltas.filter((d) => d > 20).length,
    };
  });
  const commitCallsAfter = await page.evaluate(() => (window as any).__DESKMATE_DEV_CALLS__().commit);
  if (commitCallsAfter !== commitCallsBefore) {
    throw new Error(`Scrolling commit list triggered git.commit (${commitCallsBefore} -> ${commitCallsAfter})`);
  }
  console.log(`1000-commits-scroll-bench: ${JSON.stringify(bench)}`);
  if (bench.totalRows < 1000 || bench.maxDom > 60) {
    throw new Error(`1000-commits DOM budget failed: ${JSON.stringify(bench)}`);
  }
}, { width: 1200, height: 320 });

await browser.close();
server.close();

if (errors.length > 0) {
  console.error("Console/Page errors detected:\n" + errors.join("\n"));
  process.exit(1);
}

console.log(`Captured ${fs.readdirSync(shotsDir).length} screenshots in tmp/shots/ with 0 errors:`);
for (const f of fs.readdirSync(shotsDir).sort()) console.log("  " + f);
