import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 模拟已适配的论坛购买控件；支付请求只发送到本机 HTTP 服务。
function forumHtml(tid, paid, failure = false) {
  const form = `<form id="jnpar_pay_win1form" action="/plugin.php?id=jnpar_pansell:pay" method="post"><input name="tid" value="${tid}"><button type="submit" name="submit">购买</button></form>`;
  return `<!doctype html><title>资源 ${tid}</title><article>${paid
    ? `<a href="https://pan.baidu.com/s/1share${tid}?pwd=abcd">下载</a>`
    : `<a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=${tid}">点击购买</a>`}</article><script>
    document.querySelector('.jnpar-buybtn')?.addEventListener('click', event => {
      event.preventDefault(); const dialog = document.createElement('div'); dialog.id = 'fwin_content_jnpar_pay_win1';
      dialog.innerHTML = ${JSON.stringify(form)}; document.body.append(dialog);
      ${tid === '102' && !failure ? '' : `dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault(); const response = await fetch(event.target.action, { method: 'POST', body: new URLSearchParams(new FormData(event.target)) });
        const result = await response.json(); dialog.insertAdjacentHTML('beforeend', '<div class="' + (result.ok ? 'alert_info' : 'alert_error') + '">' + result.message + '</div>');
      };`}
    });</script>`;
}

// 在隔离 Edge 中实际点击并确认，验证新批次的购买-导航-刷新-扫描链路。
test('Edge 新批次点击购买并确认后兼容 AJAX 与跳转结果页，不重复提交', { timeout: 60000 }, async (t) => {
  const paid = new Set(['103']), submissions = [];
  const env = await launchFixture(t, { edge: true, handleRequest(request, response) {
    const url = new URL(request.url, 'http://local');
    if (request.method === 'POST') {
      let body = ''; request.on('data', (part) => { body += part; }); request.on('end', () => {
        const tid = new URLSearchParams(body).get('tid'); submissions.push(tid); paid.add(tid);
        response.writeHead(200, { 'Content-Type': tid === '102' ? 'text/html; charset=utf-8' : 'application/json' });
        response.end(tid === '102' ? '<div id="messagetext"><div class="alert_right">购买成功</div></div>' : JSON.stringify({ ok: true, message: '购买成功' }));
      }); return;
    }
    const tid = url.pathname.match(/thread-(\d+)/)?.[1] || '103';
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(forumHtml(tid, paid.has(tid)));
  } });
  const windowId = await env.worker.evaluate(async (base) => (await chrome.windows.create({ url: ['101', '102', '103', '101'].map((id, index) => base + '/thread-' + id + '-' + (index + 1) + '-1.html'), focused: false })).id, env.baseUrl);
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  await manager.$eval('#delay-seconds', (element) => { element.value = '0'; }); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#purchase').disabled);
  const batchId = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId')); // 界面建立的新批次身份。
  const confirmed = new Promise((resolve, reject) => manager.once('dialog', async (dialog) => {
    try { assert.match(dialog.message(), /积分/); await dialog.accept(); resolve(); } catch (error) { reject(error); }
  })); // 仅同意本机模拟站点的测试确认，不接触用户账号。
  await manager.click('#purchase'); await confirmed;
  await manager.waitForFunction(async (id) => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 20000 }, batchId);
  const state = await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), batchId);
  assert.equal(state.batch.mode, 'purchase');
  assert.deepEqual(submissions, ['101', '102']);
  assert.equal(state.batch.resources.length, 3);
  assert.ok(state.batch.resources.every((row) => row.status === 'pending_validation' && row.fileStatus === 'none'));
  assert.ok(state.batch.pages.every((page) => ['done', 'skipped'].includes(page.status)));
  const repeat = await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.command', batchId: id, command: 'start', mode: 'purchase', confirmPurchase: true }), batchId);
  assert.equal(repeat.ok, true);
  assert.deepEqual(submissions, ['101', '102']);
});

test('明确购买失败只保留该组警告，后续帖子继续完成且重开与重跑不重复扣费', { timeout: 45000 }, async (t) => {
  const submissions = [], paid = new Set(); // 本机实收请求与解锁状态，绝不调用真实支付站点。
  const env = await launchFixture(t, { root: process.env.PURCHASE_TEST_EXTENSION_DIR, handleRequest(request, response) {
    if (request.method === 'POST') {
      let body = ''; // 根据真实提交的帖子编号，仅让第一组明确失败。
      request.on('data', part => { body += part; }); request.on('end', () => {
        const tid = new URLSearchParams(body).get('tid'); submissions.push(tid);
        if (tid === '102') paid.add(tid);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: tid === '102', message: tid === '101' ? '积分不足' : '购买成功' }));
      }); return;
    }
    const tid = request.url.includes('101') ? '101' : '102';
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(forumHtml(tid, paid.has(tid), true));
  } });
  const windowId = await env.worker.evaluate(async (base) => (await chrome.windows.create({ url: ['101', '102'].map((id) => base + '/thread-' + id + '-1-1.html'), focused: false })).id, env.baseUrl);
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html');
  const created = await manager.evaluate((windowId) => chrome.runtime.sendMessage({ type: 'batch.create', windowId, settings: { delaySeconds: 0 } }), windowId);
  const result = await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.command', batchId: id, command: 'start', mode: 'purchase', confirmPurchase: true }), created.batch.id);
  assert.equal(result.ok, true, result.message);
  await manager.waitForFunction(async (id) => ['completed', 'paused'].includes((await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status), { timeout: 15000 }, created.batch.id);
  const state = await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), created.batch.id);
  assert.equal(state.batch.status, 'completed', '明确失败不能暂停后续正常帖子');
  assert.deepEqual(submissions, ['101', '102']);
  assert.equal(state.batch.pages[0].purchase.state, 'failed');
  assert.match(state.batch.pages[0].error, /积分不足/);
  assert.equal(state.batch.pages[1].purchase.state, 'done');
  assert.equal(state.batch.pages[1].status, 'done');
  assert.equal(state.batch.resources.length, 1);
  // 重新打开管理页后，验证用户能在各自组卡看见失败原因与成功结果。
  await manager.close();
  const reopened = await env.browser.newPage();
  await reopened.goto(env.origin + '/batch/manager.html?batchId=' + created.batch.id);
  await reopened.waitForSelector('.resource-group .purchase-results');
  const cards = await reopened.$$eval('.resource-group', nodes => nodes.map(node => ({
    text: node.innerText, warning: node.querySelector('.purchase-warning')?.innerText || '',
  })));
  assert.equal(cards.length, 2);
  const failed = cards.find(card => /积分不足/.test(card.text)); // 失败仅在对应来源组显示。
  const success = cards.find(card => /购买成功/.test(card.text));
  assert.ok(failed); assert.match(failed.warning, /积分不足/);
  assert.ok(success); assert.equal(success.warning, ''); assert.doesNotMatch(success.text, /积分不足/);
  assert.match(success.text, /百度/);
  const repeat = await reopened.evaluate(id => chrome.runtime.sendMessage({ type: 'batch.command', batchId: id, command: 'start', mode: 'purchase', confirmPurchase: true }), created.batch.id);
  assert.equal(repeat.ok, true);
  await reopened.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 15000 }, created.batch.id);
  assert.deepEqual(submissions, ['101', '102']);
});

for (const edge of [true, false]) test((edge ? 'Edge' : 'Chrome') + ' 扫描完成后标签换号，购买找回原组并只提交一次', { timeout: 45000 }, async t => {
  const submissions = []; // 本机服务器实收的模拟确认，区别于仅打开购买弹窗。
  const env = await launchFixture(t, { edge, root: process.env.PURCHASE_TEST_EXTENSION_DIR, handleRequest(req, res) {
    if (req.method === 'POST') {
      let body = ''; req.on('data', part => { body += part; }); req.on('end', () => {
        submissions.push(new URLSearchParams(body).get('tid'));
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, message: '购买成功' }));
      }); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(forumHtml('731', submissions.length > 0));
  } });
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html');
  const thread = env.baseUrl + '/thread-731-1-1.html'; // 只访问隔离测试服务。
  const context = await manager.evaluate(async url => {
    const { id: activeId, windowId } = await chrome.tabs.getCurrent();
    const source = await chrome.tabs.create({ windowId, url, active: false });
    // 本例测试“扫描完成后换号”；Edge 的 create 可早于首次地址提交，先等夹具成为真实原帖，不放宽生产端身份校验。
    for (let attempt = 0; ; attempt++) {
      const loaded = await chrome.tabs.get(source.id);
      if (loaded.url === url && !loaded.pendingUrl && loaded.status === 'complete') break;
      if (attempt >= 150) throw new Error('本机测试原帖未完成首次导航');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.create', windowId, settings: { delaySeconds: 0, restoreDiscarded: true } });
    await chrome.runtime.sendMessage({ type: 'batch.command', batchId: batch.id, command: 'start', mode: 'scan' });
    return { batchId: batch.id, pageId: batch.pages.find(p => p.tabId === source.id).id, oldId: source.id, windowId, activeId };
  }, thread);
  const command = mode => manager.evaluate(({ batchId, mode }) => chrome.runtime.sendMessage({ type: 'batch.command', batchId, command: 'start', mode, confirmPurchase: true }), { batchId: context.batchId, mode });
  const settled = async () => {
    await manager.waitForFunction(async id => ['completed', 'paused'].includes((await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status), { timeout: 20000 }, context.batchId);
    return manager.evaluate(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, context.batchId);
  };
  const scanned = await settled();
  const scannedPage = scanned.pages.find(p => p.id === context.pageId); // 若首次扫描失败，报告阶段而不是只显示 undefined。
  assert.equal(scannedPage.purchaseRequired, true, scannedPage.status + '：' + (scannedPage.error || scannedPage.url)); assert.deepEqual(submissions, []);
  const sleepingId = await manager.evaluate(async ({ context, thread }) => {
    await chrome.tabs.remove(context.oldId); // 确保即使该浏览器的丢弃保留编号，也覆盖旧编号失效。
    const next = await chrome.tabs.create({ windowId: context.windowId, url: thread, active: false });
    for (let i = 0; i < 100; i++) {
      const current = await chrome.tabs.get(next.id);
      if (current.status === 'complete' && current.url === thread) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return (await chrome.tabs.discard(next.id)).id;
  }, { context, thread });
  assert.notEqual(sleepingId, context.oldId);
  assert.equal((await command('purchase')).ok, true);
  const after = await settled(), page = after.pages.find(p => p.id === context.pageId);
  assert.equal(after.status, 'completed', page.error); assert.deepEqual(submissions, ['731']);
  assert.equal(page.purchase.state, 'done'); assert.ok(page.purchase.submittedAt); assert.equal(page.status, 'done');
  const tabs = await manager.evaluate(windowId => chrome.tabs.query({ windowId }), context.windowId);
  const matches = tabs.filter(tab => tab.url === thread);
  assert.equal(matches.length, 1); assert.equal(matches[0].id, page.tabId); assert.equal(matches[0].discarded, true);
  assert.equal(after.resources[0].sources[0].tabId, page.tabId); assert.equal(tabs.find(tab => tab.active).id, context.activeId);
  assert.equal((await command('purchase')).ok, true); await settled(); assert.deepEqual(submissions, ['731']);
});
