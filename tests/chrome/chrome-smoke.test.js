import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// 页面提取回归夹具：模拟 Discuz 主帖正文、外置下载框和白色反复制噪声。
const extractionFixtureHtml = `<!doctype html>
<html>
  <head>
    <title>Chrome 冒烟测试</title>
    <style>.jammer { color: #fff; font-size: 10px; }</style>
  </head>
  <body>
    <div id="post_100" class="viewbox">
      <div class="pcb">
        <div class="t_f" id="postmessage_100">
          PikPak：https://mypikpak.com/s/pikpak-id-with-dash<span class="jammer">HIDDEN99</span>
        </div>
        <div class="jnpar-pansell-wrap">
          <span>【百度：<a href="https://pan.baidu.com/s/1baiduExample">点击下载</a> 提取码：a1b2】</span>
          <span>【夸克：<a href="https://drive.quark.cn/s/quark-example">点击下载</a>】</span>
          <span>【迅雷：<a href="https://pan.xunlei.com/s/xunlei-example?pwd=x1y2">点击下载</a>】</span>
          <span>【解压密码：zip#!】</span>
        </div>
      </div>
    </div>
  </body>
</html>`;

function findChromeExecutable() {
  const candidates = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);

  if (process.platform === 'win32') {
    const locations = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ];
    for (const location of locations) {
      if (location) candidates.push(join(location, 'Google/Chrome/Application/chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      const found = spawnSync('which', [name], { encoding: 'utf8' });
      if (found.status === 0 && found.stdout.trim()) candidates.push(found.stdout.trim());
    }
  }

  const executable = candidates.find((candidate) => existsSync(candidate));
  if (!executable) {
    throw new Error(
      `未找到 Google Chrome。请设置 CHROME_BIN；已检查：${candidates.join(', ') || '无默认路径'}`
    );
  }
  return executable;
}

async function listen(server) {
  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => rejectListen(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolveListen();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string', '本地测试服务器没有取得端口');
  return address.port;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

async function readSessionRules(worker) {
  let rules = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    rules = await worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
    const ids = rules.map((rule) => rule.id).sort((a, b) => a - b);
    if (ids.length === 3 && ids.every((id, index) => id === index + 1)) return rules;
    await delay(100);
  }
  return rules;
}

async function openPanelWithShortcut(page, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await page.keyboard.down('Alt');
    await page.keyboard.press('KeyQ');
    await page.keyboard.up('Alt');

    const isOpen = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      return host?.shadowRoot?.querySelector('#ns-panel')?.hidden === false;
    });
    if (isOpen) return;
    await delay(50);
  }
  assert.fail('Alt+Q 未能在超时时间内打开保存面板');
}

test('Chrome loads the extension and runs its main local surfaces', { timeout: 60_000 }, async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'netdisk-saver-chrome-'));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(extractionFixtureHtml);
  });

  let browser;
  try {
    const port = await listen(server);
    browser = await puppeteer.launch({
      browser: 'chrome',
      executablePath: findChromeExecutable(),
      headless: true,
      pipe: true,
      enableExtensions: [root],
      userDataDir: profileDir,
    });

    const workerTarget = await browser.waitForTarget(
      (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
      { timeout: 20_000 }
    );
    const worker = await workerTarget.worker();
    assert.ok(worker, '扩展后台 Service Worker 未启动');
    const extensionId = new URL(workerTarget.url()).host;

    const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.minimum_chrome_version, '101');
    assert.equal(manifest.version, '1.0.0');

    const rules = await readSessionRules(worker);
    assert.deepEqual(
      rules.map((rule) => rule.id).sort((a, b) => a - b),
      [1, 2, 3],
      `DNR 会话规则不完整，实际规则：${rules.map((rule) => rule.id).join(', ')}`
    );

    const optionsPage = await browser.newPage();
    await optionsPage.goto(`chrome-extension://${extensionId}/options/options.html`, {
      waitUntil: 'domcontentloaded',
    });
    assert.equal(await optionsPage.title(), '网盘快存 · 配置');
    for (const selector of [
      '#shortcut',
      '#rootpath',
      '#save',
      '[data-platform="baidu"]',
      '[data-platform="quark"]',
      '[data-platform="pikpak"]',
    ]) {
      assert.ok(await optionsPage.$(selector), `配置页缺少控件：${selector}`);
    }

    const page = await browser.newPage();
    const testUrl = `http://127.0.0.1:${port}/`;
    await page.goto(testUrl, { waitUntil: 'load' });
    await page.waitForSelector('#netdisk-saver-host', { timeout: 10_000 });
    const initiallyHidden = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      return host?.shadowRoot?.querySelector('#ns-panel')?.hidden;
    });
    assert.equal(initiallyHidden, true, `面板初始状态异常，页面：${testUrl}`);

    await openPanelWithShortcut(page);
    const isOpen = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      return host?.shadowRoot?.querySelector('#ns-panel')?.hidden === false;
    });
    assert.equal(isOpen, true, 'Alt+Q 应打开保存面板');

    // 点击真实面板按钮，验证页面扫描会过滤反复制噪声并覆盖主帖外置下载框。
    const extraction = await page.evaluate(() => {
      const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
      shadow.getElementById('ns-pagelinks').click();
      return {
        rows: [...shadow.querySelectorAll('.ns-row')].map((row) => ({
          link: row.querySelector('.ns-link-input').value,
          pwd: row.querySelector('.ns-pwd-input').value,
          badge: row.querySelector('.ns-badge').textContent,
        })),
        resourcePassword: shadow.getElementById('ns-respwd').value,
      };
    });
    const extractedByLink = Object.fromEntries(
      extraction.rows.map((row) => [row.link, { pwd: row.pwd, badge: row.badge }])
    );
    assert.deepEqual(extractedByLink, {
      'https://mypikpak.com/s/pikpak-id-with-dash': { pwd: '', badge: 'PikPak' },
      'https://pan.baidu.com/s/1baiduExample': { pwd: 'a1b2', badge: '百度 · 提取码 a1b2' },
      'https://pan.quark.cn/s/quark-example': { pwd: '', badge: '夸克' },
      'https://pan.xunlei.com/s/xunlei-example': {
        pwd: 'x1y2',
        badge: '迅雷 · 提取码 x1y2',
      },
    });
    assert.equal(extraction.resourcePassword, 'zip#!');
  } finally {
    if (browser) await browser.close();
    await closeServer(server);
    await rm(profileDir, { recursive: true, force: true });
  }
});
