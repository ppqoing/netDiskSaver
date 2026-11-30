import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('300 个真实标签（建批前丢弃 240 个、建批后再丢弃 40 个）完成批量扫描、本地入库和结果导出', { timeout: 180000 }, async (t) => {
  const env = await launchFixture(t, { handleRequest(request, response) {
    const number = Number(new URL(request.url, 'http://local').searchParams.get('n') || 0);
    const hash = (number % 30).toString(16).padStart(40, '0');
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(`<title>本地测试资源 ${number}</title><article>${number % 10 ? 'magnet:?xt=urn:btih:' + hash : '没有资源链接'}</article>${number === 8 ? '<a class="jnpar-buybtn">点击购买</a>' : ''}`);
  } });
  const windowId = await env.worker.evaluate(async (baseUrl) => (await chrome.windows.create({ url: baseUrl + '/?n=0', focused: false })).id, env.baseUrl);
  // 每次只创建 30 页，避免并行运行浏览器测试时单次协议调用超过 15 秒。
  for (let start = 1; start < 300; start += 30) await env.worker.evaluate(async ({ baseUrl, windowId, start }) => {
    for (let number = start; number < Math.min(start + 30, 300); number++) {
      const tab = await chrome.tabs.create({ windowId, url: baseUrl + '/?n=' + number, active: false });
      // 等导航提交后再丢弃，否则 Chromium 可能把尚未导航的空白页丢弃。
      if (number <= 240) {
        for (let attempt = 0; attempt < 100; attempt++) {
          if ((await chrome.tabs.get(tab.id)).url === baseUrl + '/?n=' + number) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await chrome.tabs.discard(tab.id);
      }
    }
  }, { baseUrl: env.baseUrl, windowId, start });
  const scope = await env.worker.evaluate(async (windowId) => {
    const tabs = await chrome.tabs.query({ windowId });
    return { windowId, count: tabs.length, discarded: tabs.filter((tab) => tab.discarded).length };
  }, windowId);
  assert.equal(scope.count, 300); assert.equal(scope.discarded, 240);
  console.log('真实标签快照:', scope);
  const page = await env.browser.newPage(); await page.goto(env.origin + '/batch/manager.html?windowId=' + scope.windowId);
  await page.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  // 此场景测 300 标签吞吐；间隔另用可控时钟测试，避免 27 条记录额外等待两分多钟。
  await page.$eval('#delay-seconds', (element) => { element.value = '0'; });
  await page.click('#create-batch');
  await page.waitForFunction(() => !document.querySelector('#start').disabled);
  for (let first = 241; first <= 280; first += 10) await env.worker.evaluate(async ({ windowId, first }) => {
    const tabs = await chrome.tabs.query({ windowId }); // 每批十个；覆盖排队扫描之前才发生的真实丢弃。
    for (const tab of tabs) {
      const n = Number(new URL(tab.url).searchParams.get('n'));
      if (n >= first && n < first + 10) await chrome.tabs.discard(tab.id);
    }
  }, { windowId, first });
  assert.equal(await env.worker.evaluate(async windowId => (await chrome.tabs.query({ windowId, discarded: true })).length, windowId), 280);
  await page.click('#start');
  // 分次读取避免单次 CDP 等待超过协议上限；每次只是只读界面状态。
  for (let attempt = 0; attempt < 280; attempt++) {
    if (await page.$eval('#scope', (element) => element.textContent.includes('本轮处理结束'))) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const result = await page.evaluate(async () => {
    const batchId = new URL(location.href).searchParams.get('batchId');
    return chrome.runtime.sendMessage({ type: 'batch.export', batchId });
  });
  assert.equal(result.ok, true); assert.equal(result.report.pages.length, 300);
  console.log('需操作页样本:', result.report.pages.filter((row) => row.status === 'needs_attention').slice(0, 3));
  assert.equal(result.report.pages.filter((row) => ['done', 'needs_attention'].includes(row.status)).length, 300);
  assert.equal(result.report.resources.length, 27); // 30 个哈希中，3 个仅出现在无链接页。
  assert.ok(result.report.resources.every((row) => row.status === 'local_saved'));
  assert.equal(result.report.pages.filter((row) => row.status === 'needs_attention').length, 1);
  assert.equal(result.report.summary.resources.succeeded, 27);
  assert.equal(result.report.summary.size.all.status, 'unknown');
  assert.equal(await env.worker.evaluate(async (windowId) => (await chrome.tabs.query({ windowId })).filter((tab) => tab.autoDiscardable === false).length, scope.windowId), 0);
});
