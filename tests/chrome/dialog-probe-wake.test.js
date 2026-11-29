import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 丢弃真实标签再点击组内诊断；服务器和网页分别记录最终提交，不能仅信任报告文字。
for (const edge of [true, false]) test((edge ? 'Edge' : 'Chrome') + ' 休眠原帖直接检测弹窗，自动唤醒且零购买', { timeout: 30000 }, async t => {
  let posts = 0; // 只统计隔离本机站点，不接触用户账号。
  const loads = new Map(); // 另一组不得随诊断一起被唤醒或刷新。
  const env = await launchFixture(t, { edge, root: process.env.PROBE_TEST_EXTENSION_DIR, handleRequest(req, res) {
    if (req.method === 'POST') posts++;
    if (!req.url.startsWith('/thread-')) { res.writeHead(204); res.end(); return; }
    const tid = req.url.includes('202') ? '202' : '101';
    loads.set(tid, (loads.get(tid) || 0) + 1);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><title>原帖 ${tid}</title><a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=${tid}">点击购买</a><script>
      window.counts = { opens: 0, confirms: 0, submits: 0 };
      document.addEventListener('click', event => { if (event.target.closest('button[type=submit]')) counts.confirms++; });
      document.addEventListener('submit', () => counts.submits++);
      document.querySelector('a').onclick = () => {
        counts.opens++; const dialog = document.createElement('div'); dialog.id = 'fwin_content_jnpar_pay_win1';
        dialog.innerHTML = '<form id="jnpar_pay_win1form" method="post" action="/plugin.php?id=jnpar_pansell:pay"><input name="tid" value="${tid}"><button type="submit" name="submit">购买</button></form>';
        document.body.append(dialog);
      };
    </script>`);
  } });
  const main = await env.browser.newPage(); await main.goto(env.origin + '/batch/manager.html');
  const context = await main.evaluate(async base => {
    const manager = await chrome.tabs.getCurrent(), tabs = []; // 当前工作台是需要归还的活动页。
    for (const tid of ['101', '202']) tabs.push(await chrome.tabs.create({ windowId: manager.windowId, url: base + '/thread-' + tid + '-1-1.html', active: false }));
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await Promise.all(tabs.map(tab => chrome.tabs.get(tab.id)))).every((tab,i) =>
        tab.status === 'complete' && !tab.pendingUrl && tab.url === base+'/thread-'+['101','202'][i]+'-1-1.html')) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.create', windowId: manager.windowId });
    for (const tab of tabs) await chrome.tabs.discard(tab.id);
    const sleepingTabs = await chrome.tabs.query({ windowId: manager.windowId });
    return { batchId: batch.id, groupId: batch.groups.find(group => group.url.includes('thread-101')).id,
      pageId: batch.pages.find(page => page.url.includes('thread-101')).id, managerId: manager.id, windowId: manager.windowId,
      sleeping: sleepingTabs.filter(tab => tab.url.startsWith(base + '/thread-')).map(tab => tab.discarded) };
  }, env.baseUrl);
  assert.deepEqual(context.sleeping, [true, true]);
  await main.goto(env.origin + '/batch/manager.html?batchId=' + context.batchId);
  const selector = '.resource-group[data-group-id="' + context.groupId + '"]';
  await main.waitForSelector(selector + ' .probe-dialog:enabled');
  const otherLoads = loads.get('202'); // 管理页导航及浏览器预加载都已结束，只计本次点击之后的原帖请求。
  await main.click(selector + ' .probe-dialog');
  await main.waitForFunction(() => document.querySelector('.probe-result') || document.querySelector('#activity-log').textContent.includes('[弹窗检测]'), { timeout: 12000 });
  const result = await main.evaluate(async value => {
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.get', batchId: value.batchId });
    return { page: batch.pages.find(page => page.id === value.pageId), tabs: await chrome.tabs.query({ windowId: value.windowId }) };
  }, context);
  assert.equal(result.page.dialogProbe?.ready, true, await main.$eval('#message', node => node.textContent));
  assert.equal(result.page.purchase, undefined); assert.equal(posts, 0);
  assert.equal(result.tabs.find(tab => tab.active).id, context.managerId);
  assert.equal(result.tabs.find(tab => tab.url.includes('thread-202')).discarded, true);
  assert.equal(loads.get('202'), otherLoads);
  const source = result.tabs.find(tab => tab.url.includes('thread-101'));
  assert.equal(source.discarded, false);
  // 只读取目标页计数，避免测试框架枚举休眠页时建立调试连接而意外唤醒其他组。
  const sourceTarget = await env.browser.waitForTarget(target => target.type() === 'page' && target.url() === source.url);
  const counts = await (await sourceTarget.page()).evaluate(() => window.counts);
  assert.deepEqual(counts, { opens: 1, confirms: 0, submits: 0 });
});
