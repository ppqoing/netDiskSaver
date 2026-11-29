import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

// 扩展源码根目录，供真实 Chrome 加载本地开发版。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// 定位本机 Chrome，以便启动隔离的扩展集成测试。
function findChromeExecutable() {
  const candidates = [process.env.CHROME_BIN];
  if (process.platform === 'win32') {
    for (const key of ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA']) {
      if (process.env[key]) candidates.push(join(process.env[key], 'Google/Chrome/Application/chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium');
  }
  const executable = candidates.find((candidate) => candidate && existsSync(candidate));
  assert.ok(executable, '未找到 Chrome；请设置 CHROME_BIN');
  return executable;
}

// 生成带购买入口、确认弹窗或下载链接的测试页面。
function pageHtml({ paid = false, hasPurchase = false, failPayment = false, navigation = false } = {}) {
  return `<!doctype html><html><head><title>购买填充 fixture</title></head><body>
    <div id="post_100" class="viewbox"><div class="pcb">
      ${paid
        ? '<div class="jnpar-pansell-wrap"><div class="jnpar-pansell-links"><div class="jnpar-pansell-item"><a href="https://pan.baidu.com/s/1paidShare?pwd=ab12">点击下载</a></div></div></div>'
        : '<div id="postmessage_100" class="t_f"><a href="https://pan.baidu.com/s/1directShare?pwd=cd34">分享链接</a></div>'}
      ${hasPurchase && !paid ? `<div class="jnpar-pansell-buy"><a class="jnpar-buybtn" href="jnpar_pansell-pay.html?tid=787266&amp;pid="
        onclick="showWindow('jnpar_pay_win1',this.href,'get','0');return false;">点击购买</a></div>` : ''}
    </div></div>
    <div id="fwin_content_unrelated"><form><button type="submit" name="submit">购买</button></form></div>
    <script>
      document.querySelector('#fwin_content_unrelated button').addEventListener('click', (event) => {
        event.preventDefault(); window.unrelatedClicks = (window.unrelatedClicks || 0) + 1;
      });
      window.showWindow = function () {
        setTimeout(() => {
          const modal = document.createElement('div');
          modal.id = 'fwin_content_jnpar_pay_win1';
          modal.innerHTML = '<form id="jnpar_pay_win1form" action="/plugin.php?id=jnpar_pansell:pay" method="post">' +
            '<input name="tid" value="787266"><input name="result" value="${failPayment ? 'fail' : 'success'}">' +
            '${navigation ? '<input name="navigation" value="1">' : ''}' +
            '<button type="submit" name="submit">购买</button><button type="button" id="closebtn">取消</button></form>';
          document.body.append(modal);
          const form = modal.querySelector('form');
          form.addEventListener('submit', async (event) => {
            if (form.querySelector('[name="navigation"]')) return;
            event.preventDefault();
            const response = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)) });
            const result = await response.json();
            const message = document.createElement('div');
            message.className = result.ok ? 'alert_info' : 'alert_error';
            message.textContent = result.message;
            modal.append(message);
          });
        }, 150);
      };
    </script>
  </body></html>`;
}

// 使用真实扩展面板覆盖购买、刷新恢复、失败提示和草稿保留。
test('购买并填充只确认指定购买、成功刷新续跑一次，失败不刷新', { timeout: 60_000 }, async (t) => {
  // 独立临时 Chrome 配置，测试结束时删除。
  const profileDir = await mkdtemp(join(tmpdir(), 'netdisk-saver-purchase-'));
  // 记录本地帖子加载次数，区分原页刷新与失败停留。
  const pageLoads = new Map();
  // 记录本地模拟支付请求，断言没有重复提交。
  const submissions = [];
  // 仅记录本次测试确认购买成功的帖子。
  const boughtThreads = new Set();
  // 本机 HTTP fixture：提供帖子、确认表单及支付响应。
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'POST' && url.pathname === '/plugin.php') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        submissions.push(body);
        const fields = new URLSearchParams(body);
        if (fields.get('result') !== 'fail') boughtThreads.add('/thread-787266-1-2.html');
        if (fields.get('navigation') === '1') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end('<!doctype html><html><body><div id="messagetext"><div class="alert_right">购买成功</div></div></body></html>');
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(fields.get('result') === 'fail'
          ? JSON.stringify({ ok: false, message: '积分不足' })
          : JSON.stringify({ ok: true, message: '购买成功' }));
      });
      return;
    }

    if (url.pathname.startsWith('/thread-')) {
      pageLoads.set(url.pathname, (pageLoads.get(url.pathname) || 0) + 1);
      const failPayment = url.searchParams.has('fail');
      const navigation = url.searchParams.has('navigation');
      const paid = !failPayment && boughtThreads.has(url.pathname);
      const hasPurchase = url.pathname.includes('787266');
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(pageHtml({ paid, hasPurchase: hasPurchase && !paid, failPayment, navigation }));
      return;
    }
    response.writeHead(404).end();
  });

  let browser;
  try {
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const port = server.address().port;
    browser = await puppeteer.launch({
      browser: 'chrome',
      executablePath: findChromeExecutable(),
      headless: true,
      pipe: true,
      enableExtensions: [root],
      userDataDir: profileDir,
    });
    console.log(JSON.stringify({ testBrowserPid: browser.process().pid, startedAt: new Date().toISOString(), command: browser.process().spawnargs, port })); // 仅记录隔离测试身份，不使用真实账号配置。
    const workerTarget = await browser.waitForTarget(
      (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
      { timeout: 20_000 }
    );

    await (await workerTarget.worker()).evaluate(() => chrome.storage.local.set({ settings: { panelDomains: ['127.0.0.1'] } }));
    // 打开已启用面板的本地帖子并从真实悬浮面板入口进入表单。
    async function openFixture(path) {
      const page = await browser.newPage();
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'load' });
      await page.waitForSelector('#netdisk-saver-host', { timeout: 10_000 });
      await page.click('pierce/#ns-launcher');
      assert.deepEqual(pageErrors, [], 'fixture 页面脚本不应有语法或运行错误');
      assert.ok(await page.evaluate(() => document.querySelector('#netdisk-saver-host').shadowRoot
        .getElementById('ns-buyfill').offsetWidth > 0), '展开后购买入口应可用');
      return page;
    }

    // 点击面板新按钮并读取点击后的禁用状态。
    async function clickBuyFill(page) {
      await page.waitForSelector('#netdisk-saver-host');
      return page.evaluate(() => {
        const button = document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-buyfill');
        if (!button) return { exists: false };
        button.click();
        return { exists: true, disabled: button.disabled };
      });
    }

    await t.test('无购买按钮时直接抽取且不触发无关购买弹窗或刷新', async () => {
      const path = '/thread-787066-1-2.html';
      const page = await openFixture(path);
      assert.equal(await page.$('a.jnpar-buybtn'), null, '无购买验收页不应包含购买入口');
      const initialLoads = pageLoads.get(path);
      const result = await clickBuyFill(page);
      assert.equal(result.exists, true, '面板应提供购买并自动填充按钮');
      await page.waitForFunction(() => {
        const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
        return [...shadow.querySelectorAll('.ns-link-input')].some((input) => input.value.includes('1directShare'));
      });
      assert.equal(pageLoads.get(path), initialLoads, '无购买按钮时不应刷新页面');
      assert.equal(await page.evaluate(() => window.unrelatedClicks || 0), 0, '不得点击无关弹窗的购买按钮');
      assert.equal(submissions.length, 0, '不得提交无关表单');
      await page.close();
    });

    await t.test('购买按钮只提交指定弹窗，成功刷新后开面板并只续跑一次', async () => {
      const path = '/thread-787266-1-2.html';
      const page = await openFixture(path);
      const initialLoads = pageLoads.get(path);
      const initialSubmissions = submissions.length;
      assert.ok(await page.$('a.jnpar-buybtn'), '购买验收页应初始包含购买入口');
      const clickResult = await clickBuyFill(page);
      assert.equal(clickResult.exists, true, '面板应提供购买并自动填充按钮');
      assert.equal(clickResult.disabled, true, '处理期间应禁用按钮，避免重复确认');
      await page.waitForFunction(() => {
        const host = document.querySelector('#netdisk-saver-host');
        const shadow = host?.shadowRoot;
        return shadow?.getElementById('ns-panel')?.hidden === false &&
          [...shadow.querySelectorAll('.ns-link-input')].some((input) => input.value.includes('1paidShare'));
      });
      assert.equal(submissions.length, initialSubmissions + 1, '购买确认只能提交一次');
      assert.equal(pageLoads.get(path), initialLoads + 1, '成功后应真实刷新原帖');
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#netdisk-saver-host');
      assert.ok(await page.evaluate(() => document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-panel').hidden), '无待恢复记录时刷新只显示图标');
      assert.equal(await page.evaluate(() => document.querySelector('#netdisk-saver-host')
        .shadowRoot.querySelector('.ns-link-input').value), '', '再次刷新不再自动提取');
      assert.equal(submissions.length, initialSubmissions + 1, '后续刷新不得重复提交购买');
      await page.close();
    });

    await t.test('普通 POST 导航显示购买成功后返回原帖并恢复草稿', async () => {
      const path = '/thread-787266-1-2.html?navigation=1';
      boughtThreads.delete('/thread-787266-1-2.html'); // 每个成功分支从未购买状态开始。
      const page = await openFixture(path);
      const initialSubmissions = submissions.length;
      assert.ok(await page.$('a.jnpar-buybtn'), '导航 fixture 起始时应仍显示购买入口');
      await page.evaluate(() => {
        const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
        shadow.getElementById('ns-name').value = '购买后保留的资源名';
        shadow.getElementById('ns-otherlinks').value = 'https://example.com/manual-draft';
        shadow.getElementById('ns-respwd').value = 'zip-pass';
      });
      const clickResult = await clickBuyFill(page);
      assert.equal(clickResult.exists, true, '面板应提供购买并自动填充按钮');
      assert.equal(clickResult.disabled, true, '普通表单提交期间也应禁用按钮');
      await page.waitForFunction(() => {
        const shadow = document.querySelector('#netdisk-saver-host')?.shadowRoot;
        return shadow?.getElementById('ns-panel')?.hidden === false &&
          [...shadow.querySelectorAll('.ns-link-input')].some((input) => input.value.includes('1paidShare')) &&
          shadow.getElementById('ns-name').value === '购买后保留的资源名' &&
          shadow.getElementById('ns-otherlinks').value === 'https://example.com/manual-draft' &&
          shadow.getElementById('ns-respwd').value === 'zip-pass';
      }, { timeout: 15_000 });
      assert.equal(submissions.length, initialSubmissions + 1, '普通表单购买只能提交一次');
      assert.ok(page.url().includes('/thread-787266-1-2.html?navigation=1'), '成功结果页后应返回原帖');
      assert.equal(await page.$('a.jnpar-buybtn'), null, '成功返回的原帖应移除购买入口');
      await page.close();
    });

    await t.test('积分不足时提示用户且不刷新或重复提交', async () => {
      const path = '/thread-787266-1-2.html?fail=1';
      const page = await openFixture(path);
      const initialLoads = pageLoads.get('/thread-787266-1-2.html');
      const initialSubmissions = submissions.length;
      assert.ok(await page.$('a.jnpar-buybtn'), '购买失败 fixture 应包含购买入口');
      const clickResult = await clickBuyFill(page);
      assert.equal(clickResult.exists, true, '面板应提供购买并自动填充按钮');
      await page.waitForFunction(() => {
        const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
        const modal = document.getElementById('fwin_content_jnpar_pay_win1');
        return /积分不足/.test(modal?.querySelector('.alert_error')?.textContent || '') &&
          /积分不足/.test(shadow.getElementById('ns-status').textContent);
      });
      assert.equal(pageLoads.get('/thread-787266-1-2.html'), initialLoads, '购买失败时不应刷新');
      assert.equal(submissions.length, initialSubmissions + 1, '购买失败后不得自动再次提交');
      await page.close();
    });
  } finally {
    if (browser) await browser.close();
    if (server.listening) await new Promise((resolveClose) => server.close(resolveClose));
    await rm(profileDir, { recursive: true, force: true });
  }
});
