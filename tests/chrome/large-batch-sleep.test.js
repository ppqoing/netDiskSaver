import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('隔离 Edge 中扫描 24 个休眠页：旧配置线性常驻，恢复休眠后不累积', { timeout: 120000 }, async t => {
  const env = await launchFixture(t, { edge: true, html: '<!doctype html><title>休眠内存夹具</title><article>仅扫描，不购买</article>' });
  const target = await env.worker.evaluate(async baseUrl => {
    const window = await chrome.windows.create({ url: 'about:blank', focused: false }); // 保留独立前台页，不借用用户工作区。
    const urls = []; // 只统计本次测试创建的后台页，Edge 丢弃时可能替换编号。
    for (let n = 0; n < 24; n++) {
      const url = baseUrl + '/?sleep=' + n;
      const tab = await chrome.tabs.create({ windowId: window.id, url, active: false });
      for (let attempt = 0; attempt < 100; attempt++) {
        const current = await chrome.tabs.get(tab.id);
        if (current.url === url && current.status === 'complete') break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await chrome.tabs.discard(tab.id);
      urls.push(url);
    }
    return { windowId: window.id, urls };
  }, env.baseUrl);
  const scannerPage = await env.browser.newPage(); // 扩展页支持动态导入，Service Worker 禁止此操作。
  await scannerPage.goto(env.origin + '/batch/manager.html');
  // 每次协议调用只扫描四页，避免慢机器上单次调用触发协议超时。
  async function scanRound(restoreDiscarded) {
    const counts = []; // 每四页复核一次真正的 discarded 状态，而非界面文字。
    for (let start = 0; start < target.urls.length; start += 4) {
      const sample = await scannerPage.evaluate(async ({ target, start, restoreDiscarded }) => {
        const { createTabScanner } = await import(chrome.runtime.getURL('batch/tab-scanner.js'));
        const scanner = createTabScanner();
        const results = [];
        for (let index = start; index < Math.min(start + 4, target.urls.length); index++) {
          const tab = (await chrome.tabs.query({ windowId: target.windowId })).find(tab => tab.url === target.urls[index]);
          results.push(await scanner.scanTab({ tabId: tab.id, windowId: tab.windowId, url: tab.url }, { token: `sleep-${index}`, restoreDiscarded, timeoutMs: 5000 }));
        }
        const tabs = await chrome.tabs.query({ windowId: target.windowId });
        return { results, awake: tabs.filter(tab => target.urls.includes(tab.url) && !tab.discarded).length };
      }, { target, start, restoreDiscarded });
      assert.ok(sample.results.every(result => result.status === 'done'), JSON.stringify(sample.results));
      counts.push(sample.awake);
    }
    return counts;
  }
  const before = await scanRound(false);
  await env.worker.evaluate(async target => {
    for (const tab of await chrome.tabs.query({ windowId: target.windowId })) {
      if (target.urls.includes(tab.url)) await chrome.tabs.discard(tab.id);
    }
  }, target);
  const after = await scanRound(true);
  console.log(JSON.stringify({ sleepRetention: { before, after, totalTabs: target.urls.length } }));
  assert.deepEqual(before, [4, 8, 12, 16, 20, 24]);
  assert.deepEqual(after, [0, 0, 0, 0, 0, 0]);
});
