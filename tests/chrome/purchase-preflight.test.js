import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 正文已加载时，无关图片不得使购买前的只读扫描等待整个标签 complete。
test('Edge 购买前正文就绪但无关子资源悬挂，仍识别原帖并仅本机购买一次', { timeout: 60000 }, async t => {
  let blockImage = false; // 首轮正常扫描后才悬挂图片，购买成功刷新恢复正常加载。
  let imageRequests = 0; // 证明浏览器确实请求了尚未完成的无关资源。
  const submissions = []; // 仅本机 HTTP 服务器收到的模拟支付，不使用真实论坛账号。
  const env = await launchFixture(t, { edge: true, root: process.env.PURCHASE_TEST_EXTENSION_DIR,
    handleRequest(req, res) {
      const url = new URL(req.url, 'http://local'); // 根据本机请求路径分派夹具响应。
      if (url.pathname === '/unrelated-image') { imageRequests++; return; }
      if (req.method === 'POST') {
        let body = ''; // 记录正式购买链路发来的帖子身份。
        req.on('data', part => { body += part; });
        req.on('end', () => {
          submissions.push(new URLSearchParams(body).get('tid'));
          blockImage = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: '购买成功' }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>资源 341</title><article id="postmessage_341">${submissions.length
        ? '<a href="https://pan.baidu.com/s/1preflight341?pwd=abcd">下载</a>'
        : '<a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=341">点击购买</a>'}</article>
        <script>document.querySelector('.jnpar-buybtn')?.addEventListener('click', event => {
          event.preventDefault(); const dialog = document.createElement('div'); dialog.id = 'fwin_content_jnpar_pay_win1';
          dialog.innerHTML = '<form action="/plugin.php?id=jnpar_pansell:pay" method="post" id="jnpar_pay_win1form"><input name="tid" value="341"><button type="submit" name="submit">购买</button></form>';
          document.body.append(dialog); dialog.querySelector('form').onsubmit = async event => {
            event.preventDefault(); const result = await (await fetch(event.target.action, { method: 'POST', body: new URLSearchParams(new FormData(event.target)) })).json();
            dialog.insertAdjacentHTML('beforeend', '<div class="alert_info">' + result.message + '</div>');
          };
        });</script>${blockImage ? '<img src="/unrelated-image" alt="无关装饰">' : ''}`);
    } });
  const manager = await env.browser.newPage(); // 使用真实扩展消息与持久化批次，不替换扫描实现。
  await manager.goto(env.origin + '/batch/manager.html');
  const threadUrl = env.baseUrl + '/thread-341-1-1.html'; // 测试页面及支付均限制在本机。
  const context = await manager.evaluate(async url => {
    const window = await chrome.windows.create({ url, focused: false });
    // 初轮基线必须完整载入；只有后面的刷新故意停留在 interactive。
    for (let attempt = 0; attempt < 100; attempt++) {
      const tab = await chrome.tabs.get(window.tabs[0].id);
      if (tab.url === url && tab.status === 'complete') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.create', windowId: window.id, settings: { delaySeconds: 0 } });
    await chrome.runtime.sendMessage({ type: 'batch.command', batchId: batch.id, command: 'start', mode: 'scan' });
    return { batchId: batch.id, tabId: window.tabs[0].id };
  }, threadUrl);
  // 等待正式批次停止，再检查购买入口确实被识别，避免把半页误当作已解锁。
  async function settled() {
    const deadline = Date.now() + 35000; // 单次协议调用不跨越旧实现的扫描超时，便于保留真实失败状态。
    while (Date.now() < deadline) {
      const batch = await manager.evaluate(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, context.batchId);
      if (['completed', 'paused'].includes(batch.status)) return batch;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('批次未在 35 秒内结束');
  }
  const scanned = await settled(); // 预先建立真实扫描结果，购买前刷新则保留同一帖子身份。
  assert.equal(scanned.pages[0].purchaseRequired, true);
  assert.deepEqual(submissions, []);
  const source = (await env.browser.pages()).find(page => page.url() === threadUrl); // 正式批次对应的浏览器标签。
  assert.ok(source);
  blockImage = true;
  await source.reload({ waitUntil: 'domcontentloaded' });
  await source.waitForSelector('.jnpar-buybtn');
  assert.ok(imageRequests > 0, '无关图片请求必须已经悬挂');
  assert.equal(await source.evaluate(() => document.readyState), 'interactive');
  assert.equal(await manager.evaluate(async id => (await chrome.tabs.get(id)).status, context.tabId), 'loading');
  const started = await manager.evaluate(id => chrome.runtime.sendMessage({ type: 'batch.command', batchId: id, command: 'start', mode: 'purchase', confirmPurchase: true }), context.batchId); // 仅确认本机模拟购买。
  assert.equal(started.ok, true, started.message);
  const purchased = await settled(); // 无关图片始终未响应，成功只能来自就绪正文的扫描。
  t.diagnostic(JSON.stringify({ status: purchased.status, page: purchased.pages[0], submissions, imageRequests }));
  assert.deepEqual(submissions, ['341'], purchased.pages[0].error);
  assert.equal(purchased.pages[0].purchase.state, 'done');
  assert.equal(purchased.pages[0].status, 'done');
  assert.equal(purchased.resources.length, 1);
});
