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
          <p>magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567<span class="jammer">NOISE</span></p>
          <a href="magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01&amp;dn=example.zip">磁力下载</a>
        </div>
        <div class="jnpar-pansell-wrap">
          <span>【百度：<a href="https://pan.baidu.com/s/1baiduExample">点击下载</a> 提取码：a1b2】</span>
          <span>【夸克：<a href="https://drive.quark.cn/s/quark-example">点击下载</a>】</span>
          <span>【迅雷：<a href="https://pan.xunlei.com/s/xunlei-example?pwd=x1y2">点击下载</a>】</span>
          <span>【解压密码：zip#!】</span>
        </div>
      </div>
    </div>
    <aside><a href="magnet:?xt=urn:btih:2222222222222222222222222222222222222222">侧栏磁力不应提取</a></aside>
    <a hidden href="magnet:?xt=urn:btih:1111111111111111111111111111111111111111">隐藏磁力</a>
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

async function focusPanelWithShortcut(page, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await page.keyboard.down('Alt');
    await page.keyboard.press('KeyQ');
    await page.keyboard.up('Alt');

    const isOpen = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      return host?.shadowRoot?.activeElement?.matches('.ns-link-input');
    });
    if (isOpen) return;
    await delay(50);
  }
  assert.fail('Alt+Q 未能在超时时间内聚焦保存面板');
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
    console.log(JSON.stringify({ testBrowserPid: browser.process().pid, startedAt: new Date().toISOString(), command: browser.process().spawnargs, port })); // 记录本次测试的进程与监听端口，便于精确核对清理。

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
    await optionsPage.waitForFunction(() => location.pathname === '/batch/manager.html' && document.querySelector('#settings-frame')?.contentDocument?.getElementById('shortcut'));
    assert.equal(await optionsPage.title(), '网盘快存 · 综合工作台');
    const settingsFrame = optionsPage.frames().find(frame => new URL(frame.url()).pathname === '/options/settings.html');
    for (const selector of [
      '#shortcut',
      '#rootpath',
      '#panel-domains',
      '#save',
      '[data-platform="baidu"]',
      '[data-platform="quark"]',
      '[data-platform="pikpak"]',
    ]) {
      assert.ok(await settingsFrame.$(selector), `配置页缺少控件：${selector}`);
    }

    await optionsPage.bringToFront();
    await settingsFrame.waitForFunction(() => document.querySelector('#rootpath').value && !document.querySelector('#panel-domains').matches(':disabled'));
    await settingsFrame.locator('#panel-domains').fill('127.0.0.1');
    await settingsFrame.locator('#save').click();
    await settingsFrame.waitForFunction(() => document.querySelector('#save-status').textContent !== '');
    assert.equal(await settingsFrame.$eval('#save-status', el => el.textContent), '已保存');
    const page = await browser.newPage();
    const testUrl = `http://127.0.0.1:${port}/`;
    await page.goto(testUrl, { waitUntil: 'load' });
    await page.waitForSelector('#netdisk-saver-host', { timeout: 10_000 });
    const initiallyHidden = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      return host?.shadowRoot?.querySelector('#ns-panel')?.hidden;
    });
    assert.equal(initiallyHidden, true, `已配置域名初始仅显示图标，页面：${testUrl}`);

    await focusPanelWithShortcut(page);
    const isOpen = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      return host?.shadowRoot?.querySelector('#ns-panel')?.hidden === false;
    });
    assert.equal(isOpen, true, 'Alt+Q 聚焦后仍应常驻');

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

    // 暂存默认关闭；勾选应自动迁移 PikPak、保留手填链接及提取码，并提取文本和锚点磁力。
    const staged = await page.evaluate(() => {
      const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
      const option = shadow.getElementById('ns-stage-local');
      const initial = { checked: option?.checked, other: shadow.getElementById('ns-otherlinks').value };
      shadow.getElementById('ns-otherlinks').value = 'https://example.com/manual';
      const pikpakRow = [...shadow.querySelectorAll('.ns-row')].find((row) =>
        row.querySelector('.ns-link-input').value.includes('mypikpak.com')
      );
      pikpakRow.querySelector('.ns-pwd-input').value = 'p1k2';
      option?.click();
      return {
        initial,
        other: shadow.getElementById('ns-otherlinks').value,
        rows: [...shadow.querySelectorAll('.ns-link-input')].map((input) => input.value),
      };
    });
    assert.deepEqual(staged.initial, { checked: false, other: '' });
    assert.deepEqual(staged.other.split('\n'), [
      'https://example.com/manual',
      'https://mypikpak.com/s/pikpak-id-with-dash?pwd=p1k2',
      'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
      'magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01&dn=example.zip',
    ]);
    assert.equal(staged.rows.some((link) => link.includes('mypikpak.com')), false);
    assert.equal(staged.rows.length, 3);

    // 重复扫描不能重复追加；取消勾选保留暂存内容，同时恢复 PikPak 常规识别。
    const repeated = await page.evaluate(() => {
      const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
      shadow.getElementById('ns-pagelinks').click();
      const checkedRows = [...shadow.querySelectorAll('.ns-link-input')].map((input) => input.value);
      shadow.getElementById('ns-stage-local').click();
      shadow.getElementById('ns-pagelinks').click();
      return {
        checkedRows,
        other: shadow.getElementById('ns-otherlinks').value,
        rows: [...shadow.querySelectorAll('.ns-link-input')].map((input) => input.value),
      };
    });
    assert.equal(repeated.other, staged.other);
    assert.equal(repeated.checkedRows.some((link) => link.includes('mypikpak.com')), false);
    assert.equal(repeated.rows.includes('https://mypikpak.com/s/pikpak-id-with-dash'), true);

    // 仅有磁力的正文也能自动暂存；正文之外的磁力不再识别。
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#netdisk-saver-host');
    await focusPanelWithShortcut(page);
    const magnetOnly = await page.evaluate(() => {
      const host = document.querySelector('#netdisk-saver-host');
      for (const child of [...document.body.children]) {
        if (child !== host) child.remove();
      }
      const article = document.createElement('article');
      article.textContent = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';
      document.body.append(article, 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222');
      const shadow = host.shadowRoot;
      const checked = shadow.getElementById('ns-stage-local').checked;
      shadow.getElementById('ns-stage-local').click();
      return {
        checked,
        other: shadow.getElementById('ns-otherlinks').value,
        status: shadow.getElementById('ns-status').textContent,
      };
    });
    assert.equal(magnetOnly.checked, false, '刷新页面后选项应默认关闭');
    assert.equal(magnetOnly.other, 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567');
    assert.match(magnetOnly.status, /已暂存 1 条链接/, '仅有磁力时应报告暂存成功');

    // 从下载按钮自动识别 PikPak，并为其他链接框中已有的同一分享补全提取码。
    const pikpakOnly = await page.evaluate(() => {
      const anchor = document.createElement('a');
      anchor.href = 'https://mypikpak.com/s/fresh-pikpak?pwd=z9x8';
      anchor.textContent = '点击下载';
      document.querySelector('article').append(anchor);
      const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
      shadow.getElementById('ns-otherlinks').value += '\nhttps://mypikpak.com/s/fresh-pikpak';
      shadow.getElementById('ns-pagelinks').click();
      return {
        other: shadow.getElementById('ns-otherlinks').value,
        rows: [...shadow.querySelectorAll('.ns-link-input')].map((input) => input.value).filter(Boolean),
      };
    });
    assert.deepEqual(pikpakOnly.other.split('\n'), [
      'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
      'https://mypikpak.com/s/fresh-pikpak?pwd=z9x8',
    ]);
    assert.deepEqual(pikpakOnly.rows, []);

    // 只替换测试浏览器后台的网络边界：任务查询断网时，真实面板不能显示已保存或全部失败。
    await worker.evaluate(() => {
      globalThis.fetch = async (input, options = {}) => {
        const path = new URL(input).pathname; // 根据接口路径返回虚构转存响应。
        const responses = {
          '/share/verify': { errno: 0 },
          '/share/list': { errno: 0, share_id: 11, uk: 22, list: [{ fs_id: 101, server_filename: '测试.zip' }] },
          '/api/gettemplatevariable': { errno: 0, result: { bdstoken: 'test-token' } },
          '/api/create': { errno: 0, path: new URLSearchParams(options.body).get('path'), isdir: 1 },
          '/share/transfer': { errno: 0, task_id: 'ui-task-123' },
        };
        if (path === '/share/taskquery') throw new Error('测试网络中断');
        if (!responses[path]) throw new Error(`未预期的测试请求：${path}`);
        return new Response(JSON.stringify(responses[path]), { status: 200 });
      };
    });
    await page.evaluate(() => {
      const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
      const input = shadow.querySelector('.ns-link-input');
      input.value = 'https://pan.baidu.com/s/1test-share?pwd=abcd';
      input.dispatchEvent(new Event('input'));
    });
    await page.click('pierce/#ns-save');
    await page.waitForFunction(() => {
      const status = document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-status').textContent;
      return /转存完成|全部转存失败|结果待确认/.test(status);
    });
    const pendingSave = await page.evaluate(() => {
      const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
      return {
        status: shadow.getElementById('ns-status').textContent,
        rowStatus: shadow.querySelector('.ns-row-status').textContent,
        succeeded: !!shadow.querySelector('.ns-row.ns-ok'),
      };
    });
    assert.match(pendingSave.status, /结果待确认/);
    assert.match(pendingSave.rowStatus, /ui-task-123/);
    assert.doesNotMatch(pendingSave.rowStatus, /已保存|转存失败/);
    assert.equal(pendingSave.succeeded, false);
  } finally {
    if (browser) await browser.close();
    await closeServer(server);
    await rm(profileDir, { recursive: true, force: true });
  }
});
