import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';

// 插件根目录与仅用于本次测试的运行记录，方便失败后核对并清理进程。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const runtimeLogPath = join(root, 'dist/test-runtime.json');

// 使用本机 Edge；可通过 EDGE_BIN 指定其它安装位置。
function findEdge() {
  const candidates = [process.env.EDGE_BIN,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
  const executable = candidates.find((candidate) => existsSync(candidate));
  assert.ok(executable, '未找到 Edge，请设置 EDGE_BIN。');
  return executable;
}

// 条件轮询避免用固定延时判断异步标签页创建和关闭的结果。
async function until(check, message, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(80);
  }
  assert.fail(message);
}

test('真实 Edge 中完成匹配、保留、关闭、跳转及跨窗口流程', { timeout: 90_000 }, async (context) => {
  // 测试只访问本地网页；独立浏览器配置避免触碰用户的日常标签页。
  const profile = await mkdtemp(join(tmpdir(), 'edge-tab-guard-test-'));
  const runtime = { purpose: '重复标签页插件 Edge 冒烟测试', nodePid: process.pid,
    startedAt: new Date().toISOString(), profile, command: process.argv, closed: false };
  const server = createServer((request, response) => {
    const route = new URL(request.url, 'http://127.0.0.1'); // 本地测试路由。
    if (route.pathname === '/redirect') {
      response.writeHead(302, { Location: '/original' });
      response.end();
      return;
    }
    if (route.pathname === '/slow-title') {
      // 先延迟响应头，再延迟标题脚本；两段计时都超过一次普通标签事件的处理时间。
      const responseTimer = setTimeout(() => {
        if (response.destroyed) return;
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><html><head><title>页面仍在准备</title></head><body>
          <p>内容和标题分阶段到达</p><script>setTimeout(() => {
            document.title = 'Edge 重复页面测试';
          }, 900);</script></body></html>`);
      }, 450);
      response.on('close', () => clearTimeout(responseTimer));
      return;
    }
    const title = route.pathname === '/different' ? '完全不同的内容' :
      route.pathname === '/source' ? '打开链接的原页面' :
      route.pathname.startsWith('/sleeping') ? '工作区保留标题' :
      route.pathname === '/late' ? '正在准备内容' : 'Edge 重复页面测试';
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><head><title>${title}</title></head>
      <body><h1>${title}</h1><a id="open-link" href="/original">在新标签页中打开已有页面</a>${route.pathname === '/late'
        ? '<script>setTimeout(() => { document.title = "Edge 重复页面测试"; }, 700);</script>' : ''}</body></html>`);
  });
  let browser; // 本测试唯一启动的 Edge 实例，finally 中正常关闭。
  try {
    await mkdir(join(root, 'dist'), { recursive: true });
    await new Promise((ready, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', ready);
    });
    runtime.port = server.address().port;
    await writeFile(runtimeLogPath, JSON.stringify(runtime, null, 2));
    browser = await puppeteer.launch({
      browser: 'chrome', executablePath: findEdge(), headless: true, pipe: true,
      enableExtensions: [root], userDataDir: profile,
    });
    runtime.browserPid = browser.process().pid;
    runtime.browserCommand = browser.process().spawnargs;
    runtime.browserStartedAt = new Date().toISOString();
    runtime.browserVersion = await browser.version();
    await writeFile(runtimeLogPath, JSON.stringify(runtime, null, 2));
    console.log(`测试浏览器：${runtime.browserVersion}；进程：${runtime.browserPid}；本地端口：${runtime.port}`);

    // 后台就绪后才打开测试页，消除插件安装与首个创建事件之间的竞态。
    const workerTarget = await browser.waitForTarget((target) =>
      target.type() === 'service_worker' && target.url().endsWith('/background.js'));
    const worker = await workerTarget.worker();
    await until(() => worker.evaluate(async () => Boolean((await chrome.storage.session.get('guardState')).guardState)),
      '插件后台未完成初始化');
    const extensionId = new URL(workerTarget.url()).host;
    const base = `http://127.0.0.1:${runtime.port}`;
    const popupPrefix = `chrome-extension://${extensionId}/confirm/confirm.html#`;
    const original = await browser.newPage();
    await original.goto(`${base}/original`);

    // 自动化新开页也可能继承当前页为 opener。弹窗场景固定从不能注入的扩展页打开，后续场景另测页内提醒。
    const protectedOpener = await worker.evaluate(async () => (await chrome.tabs.create({
      url: chrome.runtime.getURL('about.html?popup-fixture'), active: false,
    })).id);
    async function openPopupCase() {
      const marker = 'about:blank#guard-' + crypto.randomUUID(); // 唯一空白页标识，避免同网址的两个标签混淆。
      await worker.evaluate(({ url, openerTabId }) => chrome.tabs.create({ url, openerTabId, active: true }),
        { url: marker, openerTabId: protectedOpener });
      return (await browser.waitForTarget(target => target.type() === 'page' && target.url() === marker)).page();
    }

    // 用目标列表读取用户真实看到的确认窗口，不直接调用管理器内部方法。
    async function popup() {
      const target = await browser.waitForTarget((item) => item.url().startsWith(popupPrefix), { timeout: 10_000 });
      const page = await target.page();
      await page.waitForFunction(() => document.readyState === 'complete');
      return page;
    }
    async function noPopup() {
      await until(() => browser.targets().every((target) => !target.url().startsWith(popupPrefix)), '确认窗口没有结束');
    }
    // 任一场景失败即退出，由 finally 清理，避免失败的弹窗干扰后续场景。
    async function scenario(name, action) {
      let passed = false;
      await context.test(name, async () => { await action(); passed = true; });
      assert.ok(passed, `场景失败：${name}`);
    }

    await scenario('相同网址弹窗，保留后不再次提示', async () => {
      const duplicate = await openPopupCase();
      await duplicate.goto(`${base}/original`);
      const dialog = await popup();
      assert.ok(await dialog.$('#keep'), '确认窗口应包含保留按钮');
      await dialog.waitForSelector('#keep:not([disabled])');
      assert.match(await dialog.$eval('#reason', (element) => element.textContent), /网址/);
      await dialog.setViewport({ width: 580, height: 500 });
      await dialog.screenshot({ path: join(root, 'dist/confirm-preview.png') });
      await dialog.click('#keep');
      await noPopup();
      assert.equal(duplicate.isClosed(), false);
      await duplicate.evaluate(() => { document.title = '保留后的新标题'; });
      await delay(150);
      assert.equal(browser.targets().some((target) => target.url().startsWith(popupPrefix)), false);
      await duplicate.close();
    });

    await scenario('网址不同但标题相同时可关闭新页', async () => {
      const duplicate = await openPopupCase();
      await duplicate.goto(`${base}/same-title`);
      const dialog = await popup();
      await dialog.waitForSelector('#close:not([disabled])');
      assert.equal(await dialog.$eval('#reason', (element) => element.textContent), '标题相同');
      await dialog.click('#close');
      await until(() => duplicate.isClosed(), '新页未关闭');
      assert.equal(original.isClosed(), false);
      await noPopup();
    });

    await scenario('不同页面和空白页不提示，重定向完成后正常判断', async () => {
      const different = await browser.newPage();
      await different.goto(`${base}/different`);
      const blank = await openPopupCase();
      await delay(200);
      assert.equal(browser.targets().some((target) => target.url().startsWith(popupPrefix)), false);
      await blank.goto(`${base}/redirect`);
      const dialog = await popup();
      await dialog.waitForSelector('#close:not([disabled])');
      await dialog.click('#close');
      await until(() => blank.isClosed(), '重定向后的重复页未关闭');
      await different.close();
      await noPopup();
    });

    await scenario('延迟标题可以命中；直接关闭提示视为保留', async () => {
      const late = await openPopupCase();
      await late.goto(`${base}/late`);
      const dialog = await popup();
      await dialog.waitForSelector('#keep:not([disabled])');
      await dialog.close();
      await noPopup();
      await late.evaluate(() => { document.title = 'Edge 重复页面测试 '; });
      await delay(200);
      assert.equal(late.isClosed(), false);
      assert.equal(browser.targets().some((target) => target.url().startsWith(popupPrefix)), false);
      await late.close();
    });

    await scenario('跨浏览器窗口也检测相同页面', async () => {
      const opened = await worker.evaluate((url) => chrome.windows.create({ url, type: 'normal' }), `${base}/original`);
      const dialog = await popup();
      await dialog.waitForSelector('#close:not([disabled])');
      await dialog.click('#close');
      await noPopup();
      await until(() => worker.evaluate(async (id) => !(await chrome.tabs.query({})).some((tab) => tab.windowId === id), opened.id),
        '另一窗口中的重复页未关闭');
      assert.equal(original.isClosed(), false);
    });

    // 执行真实浏览器的后台开页与中键开页，检查原页面内的可操作提示。
    const source = await browser.newPage();
    await source.goto(`${base}/source`);
    await source.bringToFront();
    const sourceTab = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url), `${base}/source`);
    async function sourcePrompt() {
      await source.waitForFunction(() => Boolean(document.querySelector('#edge-tab-guard-host')?.shadowRoot
        ?.querySelector('dialog[open] #close:not([disabled])')), { timeout: 3000 });
    }
    async function clickSourceButton(id) {
      const handle = await source.evaluateHandle((buttonId) => document.querySelector('#edge-tab-guard-host')
        .shadowRoot.getElementById(buttonId), id);
      await handle.asElement().click();
      await handle.dispose();
    }
    async function sourcePromptGone() {
      await source.waitForFunction(() => !document.querySelector('#edge-tab-guard-host')?.shadowRoot?.querySelector('dialog[open]'));
    }

    await scenario('右键开页对应的 opener 事件在原页面提示，关闭后原页面仍活动', async () => {
      const newTab = await worker.evaluate(({ url, sourceId, windowId }) => chrome.tabs.create({
        url, openerTabId: sourceId, windowId, active: false,
      }), { url: `${base}/original`, sourceId: sourceTab.id, windowId: sourceTab.windowId });
      await sourcePrompt();
      assert.equal(browser.targets().some((target) => target.url().startsWith(popupPrefix)), false);
      await source.setViewport({ width: 1080, height: 740 });
      await source.screenshot({ path: join(root, 'dist/source-prompt-preview.png') });
      await clickSourceButton('close');
      await sourcePromptGone();
      await until(() => worker.evaluate(async (id) => !(await chrome.tabs.query({})).some((tab) => tab.id === id), newTab.id),
        '后台新标签没有关闭');
      assert.equal(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).active, sourceTab.id), true);
    });

    await scenario('真实中键后台开页保留焦点，按 Esc 保留新标签', async () => {
      await source.bringToFront();
      const before = await worker.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id));
      await source.click('#open-link', { button: 'middle' });
      await sourcePrompt();
      const opened = await worker.evaluate(async (ids) => (await chrome.tabs.query({})).filter((tab) => !ids.includes(tab.id)), before);
      assert.equal(opened.length, 1);
      assert.equal(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).active, sourceTab.id), true);
      await source.keyboard.press('Escape');
      await sourcePromptGone();
      assert.equal(await worker.evaluate(async (id) => Boolean(await chrome.tabs.get(id)), opened[0].id), true);
      await worker.evaluate((id) => chrome.tabs.remove(id), opened[0].id);
    });

    await scenario('真实丢弃的未激活标签按保留标题匹配，不唤醒已有页', async () => {
      const sleeping = await browser.newPage();
      await sleeping.goto(`${base}/sleeping`);
      await source.bringToFront();
      let oldTab = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url), `${base}/sleeping`);
      // Edge 丢弃标签时可能替换标签编号，以浏览器实际返回的身份继续验收。
      const discarded = await worker.evaluate((id) => chrome.tabs.discard(id), oldTab.id);
      console.log(`休眠标签身份：${oldTab.id} -> ${discarded?.id}；状态：${discarded?.status}；已丢弃：${discarded?.discarded}`);
      oldTab = discarded || await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url), `${base}/sleeping`);
      assert.equal(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).discarded, oldTab.id), true);
      const newTab = await worker.evaluate(({ url, sourceId }) => chrome.tabs.create({ url, openerTabId: sourceId, active: false }),
        { url: `${base}/sleeping-new`, sourceId: sourceTab.id });
      await sourcePrompt();
      assert.equal(await source.evaluate(() => document.querySelector('#edge-tab-guard-host').shadowRoot.querySelector('#reason').textContent), '标题相同');
      await clickSourceButton('close');
      await sourcePromptGone();
      await until(() => worker.evaluate(async (id) => !(await chrome.tabs.query({})).some((tab) => tab.id === id), newTab.id), '新页未关闭');
      assert.equal(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).discarded, oldTab.id), true);
      await worker.evaluate((id) => chrome.tabs.remove(id), oldTab.id);
    });

    await scenario('响应和标题均延迟时持续等待，取得最终标题后在原页提醒', async () => {
      const newTab = await worker.evaluate(({ url, sourceId }) => chrome.tabs.create({ url, openerTabId: sourceId, active: false }),
        { url: `${base}/slow-title`, sourceId: sourceTab.id });
      await delay(150);
      assert.equal(await source.evaluate(() => Boolean(document.querySelector('#edge-tab-guard-host'))), false);
      await sourcePrompt();
      assert.equal(await source.evaluate(() => document.querySelector('#edge-tab-guard-host').shadowRoot.querySelector('#reason').textContent), '标题相同');
      await clickSourceButton('close');
      await sourcePromptGone();
      await until(() => worker.evaluate(async (id) => !(await chrome.tabs.query({})).some((tab) => tab.id === id), newTab.id),
        '延迟加载的新页没有关闭');
    });

    await scenario('原页面连续打开多个重复页时逐条确认', async () => {
      const opened = await worker.evaluate(async ({ url, sourceId }) => {
        const first = await chrome.tabs.create({ url, openerTabId: sourceId, active: false });
        const second = await chrome.tabs.create({ url, openerTabId: sourceId, active: false });
        return [first.id, second.id];
      }, { url: `${base}/original`, sourceId: sourceTab.id });
      await sourcePrompt();
      await clickSourceButton('keep');
      await sourcePrompt();
      await clickSourceButton('close');
      await sourcePromptGone();
      await until(() => worker.evaluate(async (ids) => (await chrome.tabs.query({})).filter((tab) => ids.includes(tab.id)).length === 1, opened),
        '排队提示未按两个独立决定处理');
      const remaining = await worker.evaluate(async (ids) => (await chrome.tabs.query({})).filter((tab) => ids.includes(tab.id)).map((tab) => tab.id), opened);
      await worker.evaluate((ids) => chrome.tabs.remove(ids), remaining);
    });

    await scenario('独立确认窗口选择保留或关闭后，仍停留在原页面', async () => {
      // 扩展说明页不可注入网页提示，实际走独立窗口回退路径。
      const protectedSource = await browser.newPage();
      await protectedSource.goto(`chrome-extension://${extensionId}/about.html`);
      await protectedSource.bringToFront();
      const protectedTab = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url), protectedSource.url());
      for (const choice of ['keep', 'close']) {
        const newTab = await worker.evaluate(({ url, sourceId, windowId }) => chrome.tabs.create({
          url, openerTabId: sourceId, windowId, active: false,
        }), { url: `${base}/original`, sourceId: protectedTab.id, windowId: protectedTab.windowId });
        const dialog = await popup();
        await dialog.waitForSelector(`#${choice}:not([disabled])`);
        await dialog.click(`#${choice}`);
        await noPopup();
        const activeIds = await worker.evaluate(async (windowId) => (await chrome.tabs.query({ windowId, active: true })).map((tab) => tab.id), protectedTab.windowId);
        assert.deepEqual(activeIds, [protectedTab.id], `选择 ${choice} 后应保留原页面`);
        assert.equal(original.isClosed(), false);
        if (choice === 'keep') await worker.evaluate((id) => chrome.tabs.remove(id), newTab.id);
        else await until(() => worker.evaluate(async (id) => !(await chrome.tabs.query({})).some((tab) => tab.id === id), newTab.id), '新页未关闭');
      }
      await protectedSource.close();
    });
  } finally {
    // 正常关闭浏览器及本地服务器，并校验临时目录后再删除。
    try {
      if (browser) await browser.close();
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      assert.equal(server.listening, false);
      const tempRoot = resolve(tmpdir()) + sep;
      assert.ok(resolve(profile).startsWith(tempRoot) && profile.includes('edge-tab-guard-test-'));
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      runtime.closed = true;
      runtime.finishedAt = new Date().toISOString();
      await writeFile(runtimeLogPath, JSON.stringify(runtime, null, 2));
    }
  }
});
