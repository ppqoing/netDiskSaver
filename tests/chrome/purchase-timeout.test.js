import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 捕获后台重建后遗留购买组阻塞整批、或重复提交已确认请求的回归。
test('Edge 购买回报失联后重建后台，旧组警告且下一组继续、不重复提交', { timeout: 45000 }, async t => {
  const submissions = []; // 本机实际收到的购买请求；旧组已提交快照不得再次扣费。
  const env = await launchFixture(t, { edge: true, root: process.env.PURCHASE_TEST_EXTENSION_DIR,
    handleRequest(req, res) {
      if (req.method === 'POST') {
        let body = ''; // 仅读取本机模拟论坛的帖子编号。
        req.on('data', part => { body += part; });
        req.on('end', () => {
          submissions.push(new URLSearchParams(body).get('tid'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: '购买成功' }));
        }); return;
      }
      const tid = req.url.includes('101') ? '101' : '102'; // 两个独立的网页组。
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>资源 ${tid}</title>${submissions.includes(tid)
        ? `<a href="https://pan.baidu.com/s/1share${tid}?pwd=abcd">下载</a>`
        : `<a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=${tid}">点击购买</a>`}
        <script>document.querySelector('.jnpar-buybtn')?.addEventListener('click', event => {
          event.preventDefault(); const dialog = document.createElement('div'); dialog.id = 'fwin_content_jnpar_pay_win1';
          dialog.innerHTML = '<form action="/plugin.php?id=jnpar_pansell:pay" method="post" id="jnpar_pay_win1form"><input name="tid" value="${tid}"><button type="submit" name="submit">购买</button></form>';
          document.body.append(dialog); dialog.querySelector('form').onsubmit = async event => {
            event.preventDefault(); const result = await (await fetch(event.target.action, { method: 'POST', body: new URLSearchParams(new FormData(event.target)) })).json();
            dialog.insertAdjacentHTML('beforeend', '<div class="alert_info">' + result.message + '</div>');
          };
        });</script>`);
    } });
  const manager = await env.browser.newPage(); // 真实工作台同时用于建立持久化状态及检查组卡。
  await manager.goto(env.origin + '/batch/manager.html');
  t.diagnostic('已打开隔离工作台');
  const batchId = await manager.evaluate(async base => {
    const { createBatch } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const window = await chrome.windows.create({ url: ['101', '102'].map(id => base + '/thread-' + id + '-1-1.html'), focused: false });
    const batch = createBatch({ windowId: window.id, tabs: window.tabs, settings: { delaySeconds: 0 } });
    batch.status = 'running'; batch.mode = 'purchase'; batch.purchaseWindowId = window.id;
    for (const page of batch.pages) { page.status = 'needs_attention'; page.purchaseRequired = true; }
    batch.pages[0].status = 'purchasing';
    batch.pages[0].purchase = { state: 'submitted', token: 'lost-content-report', submittedAt: new Date().toISOString(), deadlineAt: Date.now() - 1000 };
    await createBatchStore().putBatch(batch); return batch.id;
  }, env.baseUrl);
  t.diagnostic('已写入购买回报失联快照');
  const session = await manager.createCDPSession(); // 仅停止隔离配置内的 worker，真实模拟后台丢失内存任务。
  await session.send('ServiceWorker.enable');
  await session.send('ServiceWorker.stopAllWorkers');
  await session.detach();
  t.diagnostic('已停止旧后台，等待正式消息恢复');
  await manager.reload();
  const restored = await manager.evaluate(async id => {
    const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id });
    await chrome.alarms.create('netdisk-saver-batch', { when: Date.now() + 100 });
    return result;
  }, batchId);
  assert.equal(restored.ok, true, restored.message);
  assert.notEqual(restored.batch.status, 'paused', '单组回报失联不能暂停下一组');
  await manager.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 15000 }, batchId);
  await manager.goto(env.origin + '/batch/manager.html?batchId=' + batchId);
  await manager.waitForSelector('.purchase-warning');
  const state = await manager.evaluate(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, batchId);
  assert.equal(state.pages[0].purchase.state, 'unknown');
  assert.equal(state.pages[0].status, 'needs_attention');
  assert.match(state.pages[0].error, /不会重复购买/);
  assert.equal(state.pages[1].purchase.state, 'done');
  assert.deepEqual(submissions, ['102']);
  const cards = await manager.$$eval('.resource-group', nodes => nodes.map(node => ({ text: node.innerText, warning: !!node.querySelector('.purchase-warning') })));
  assert.equal(cards.length, 2);
  assert.equal(cards.filter(card => card.warning).length, 1);
  assert.match(cards.find(card => card.warning).text, /结果未确认/);
  assert.match(cards.find(card => !card.warning).text, /购买成功/);
  const repeat = await manager.evaluate(id => chrome.runtime.sendMessage({ type: 'batch.command', batchId: id, command: 'start', mode: 'purchase', confirmPurchase: true }), batchId);
  assert.equal(repeat.ok, true, repeat.message);
  await manager.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 5000 }, batchId);
  assert.deepEqual(submissions, ['102'], '重开工作台和重跑均不得再次提交旧组或成功组');
});
