import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('Edge 点击校验后在对应链接旁显示网盘名称，刷新保留且修改链接清空', { timeout: 45000 }, async (t) => {
  const env = await launchFixture(t, { edge: true, html: '<!doctype html><title>网页共用名称</title><article><a href="https://pan.quark.cn/s/namefixture">下载</a></article>' });
  // 仅替代隔离浏览器中的网盘网络边界，执行正式适配器、校验按钮与数据库。
  await env.worker.evaluate(() => {
    globalThis.fetch = async (address) => {
      const path = new URL(address).pathname;
      if (path.endsWith('/sharepage/token')) return new Response(JSON.stringify({ code: 0, data: { stoken: 'fixture-only' } }));
      if (path.endsWith('/sharepage/detail')) return new Response(JSON.stringify({ code: 0, metadata: { _total: 1 }, data: { list: [{ fid: 'one', file_name: '网盘实际资源.zip', size: '512', dir: false }] } }));
      throw new Error('测试拒绝未声明请求：' + path);
    };
  });
  const source = await env.browser.newPage(); await source.goto(env.baseUrl);
  const windowId = await env.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].windowId, source.url());
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#validate').disabled); await manager.click('#validate');
  await manager.waitForFunction(() => document.querySelector('.validation-result')?.textContent.includes('链接可用'));
  assert.match(await manager.$eval('.resource-card .link-meta', (element) => element.textContent), /网盘实际资源\.zip/);
  assert.equal(await manager.$eval('.group-fields input[name=name]', (element) => element.value), '网页共用名称');
  const exported = await manager.evaluate(() => chrome.runtime.sendMessage({ type: 'batch.export', batchId: new URL(location.href).searchParams.get('batchId') })); // 导出保留网盘名称，与网页共用名称分开。
  assert.equal(exported.report.resources[0].resourceName, '网盘实际资源.zip');
  await manager.reload(); await manager.waitForSelector('.resource-name');
  assert.match(await manager.$eval('.resource-name', (element) => element.textContent), /网盘实际资源\.zip/);
  await manager.$eval('.resource-card input[name=url]', (element) => { element.value = 'https://pan.quark.cn/s/replaced'; element.dispatchEvent(new Event('input', { bubbles: true })); });
  await manager.waitForFunction(() => document.querySelector('.resource-name')?.textContent.includes('未获取'));
  assert.doesNotMatch(await manager.$eval('.resource-card .link-meta', (element) => element.textContent), /网盘实际资源/);
});
