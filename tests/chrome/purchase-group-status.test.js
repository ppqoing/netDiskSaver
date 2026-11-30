import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 使用真实持久批次与工作台，验证结果不依赖日志、资源或表单重绘。
test('网页组购买结果恢复、多来源警告和编辑期间刷新', { timeout: 60000 }, async t => {
  const { browser, origin, worker } = await launchFixture(t, { edge: true, root: process.env.PURCHASE_TEST_EXTENSION_DIR });
  const page = await browser.newPage();
  await page.goto(origin + '/batch/manager.html');
  const id = await page.evaluate(async () => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    let batch = createBatch({ windowId: 7, tabs: [
      { id: 1, url: 'https://forum.test/a', title: '空资源购买' },
      { id: 2, url: 'https://forum.test/a#two', title: '重复来源' },
      { id: 3, url: 'https://forum.test/b', title: '待购买' },
    ] });
    for (const item of [...batch.pages]) batch = addExtraction(batch, item.id, { url: item.url, links: [], purchaseRequired: true });
    batch.pages[0].purchase = { state: 'unknown' }; batch.pages[0].error = '网络断开，结果未确认';
    batch.pages[1].purchase = { state: 'done', submittedAt: '2026-11-16T00:00:00Z' }; batch.pages[1].error = '';
    await createBatchStore().putBatch(batch); return batch.id;
  });
  await page.goto(origin + '/batch/manager.html?batchId=' + id);
  await page.waitForSelector('.resource-group');
  const status = await page.$eval('.resource-group', card => ({ text: card.querySelector('.purchase-results')?.textContent, warning: !!card.querySelector('.purchase-warning') }));
  assert.match(status.text || '', /结果未确认/); assert.match(status.text, /购买成功/); assert.equal(status.warning, true);
  assert.equal(await page.$eval('.resource-group:last-child', card => !!card.querySelector('.purchase-warning')), false);
  const backgrounds = await page.$$eval('.resource-group', cards => cards.map(card => getComputedStyle(card).backgroundColor));
  assert.notEqual(backgrounds[0], backgrounds[1], '警告组整体标黄，不仅文字行');
  await page.select('#filter', 'attention');
  assert.equal(await page.$$eval('.resource-group', cards => cards.length), 1, '需处理筛选保留空资源警告组');
  await page.select('#filter', 'all');
  await page.focus('.group-fields input[name=name]');
  const before = await page.$('.group-fields input[name=name]');
  await page.evaluate(async id => {
    const { createBatchStore } = await import('./store.js');
    await createBatchStore().updateBatch(id, batch => { batch.pages[0].purchase = null; batch.pages[0].scanIssue = 'purchase_not_sent'; batch.pages[0].error = '购买请求未发送：页面变化'; return batch; });
  }, id);
  await worker.evaluate(id => chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id }).catch(() => {}), id);
  await page.waitForFunction(() => document.querySelector('.purchase-results')?.textContent.includes('页面变化'));
  assert.equal(await page.evaluate(element => element === document.activeElement, before), true);
  const color = await page.$eval('.purchase-warning', element => getComputedStyle(element).backgroundColor);
  assert.notEqual(color, 'rgba(0, 0, 0, 0)');
  await page.reload(); await page.waitForSelector('.purchase-warning');
  assert.match(await page.$eval('.purchase-results', element => element.textContent), /请求未发送|未发送/);
});
