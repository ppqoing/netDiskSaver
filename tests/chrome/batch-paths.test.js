import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('旧批次链接展示并复制本次共用目录，已保存链接展示历史实际目录', { timeout: 45000 }, async (t) => {
  const env = await launchFixture(t, { edge: true });
  const page = await env.browser.newPage(); await page.goto(env.origin + '/batch/manager.html');
  const seeded = await page.evaluate(async () => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    let batch = createBatch({ windowId: 7, createdAt: '2026-10-29T00:00:00Z', settings: { delaySeconds: 0 }, tabs: [
      { id: 1, url: 'https://fixture.test/new', title: '待保存的完整标题' },
      { id: 2, url: 'https://fixture.test/saved', title: '已保存的完整标题' },
    ] });
    for (const [index, source] of batch.pages.entries()) batch = addExtraction(batch, source.id, { url: source.url, links: [{ url: 'https://pan.baidu.com/s/1Path' + index }] });
    const pending = batch.resources[0], saved = batch.resources[1]; // 两条各属一组，区分待保存目录和历史实际目录。
    pending.mode = 'local'; pending.dirPath = '/网盘快存/2026-10-29/待保存的完整标题';
    saved.status = 'cloud_saved'; saved.dirPath = '/网盘快存/2026-10-29/已保存的完整标题';
    batch.groups[0].dirPath = '/收藏/已修改的共用目录'; batch.groups[0].edited = true;
    batch.groups[1].dirPath = '/不应覆盖的历史新值';
    await createBatchStore().putBatch(batch);
    return { id: batch.id, pending: pending.id, saved: saved.id, group: batch.groups[0].id };
  });
  await page.goto(env.origin + '/batch/manager.html?batchId=' + seeded.id);
  const card = '[data-resource-id="' + seeded.pending + '"]';
  await page.waitForSelector(card);
  assert.ok(await page.$(card + ' .destination-path'), '每条链接应显示本次实际使用的目录');
  assert.match(await page.$eval(card + ' .destination-path', element => element.textContent), /\/收藏\/已修改的共用目录/);
  assert.match(await page.$eval('[data-resource-id="' + seeded.saved + '"] .destination-path', element => element.textContent), /\/网盘快存\/2026-10-29\/已保存的完整标题/);
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { globalThis.copiedPath = text; }; }); // 只替换剪贴板边界，按钮仍使用正式回调。
  await page.$eval(card, element => [...element.querySelectorAll('button')].find(button => button.textContent === '复制路径').click());
  await page.waitForFunction(() => globalThis.copiedPath === '/收藏/已修改的共用目录');
  assert.equal(await page.evaluate(() => globalThis.copiedPath), '/收藏/已修改的共用目录');
  const groupSelector = '[data-group-id="' + seeded.group + '"]'; // 聚焦编辑时界面不能重建输入框，但路径提示仍应更新。
  await page.$eval(groupSelector + ' input[name="name"]', element => {
    element.focus(); element.value = '最终目录'; element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForFunction(selector => document.querySelector(selector + ' .group-actions .autosave-state').textContent.includes('已自动保存'), {}, groupSelector);
  assert.match(await page.$eval(card + ' .destination-path', element => element.textContent), /^.*\/网盘快存\/\d{4}-\d\d-\d\d\/最终目录/);
  await page.$eval(card, element => [...element.querySelectorAll('button')].find(button => button.textContent === '复制路径').click());
  await page.waitForFunction(() => globalThis.copiedPath.endsWith('/最终目录'));
  await page.click('#start');
  await page.waitForFunction(() => document.querySelector('#scope').textContent.includes('本轮处理结束'));
  const result = await page.evaluate(id => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), seeded.id);
  assert.match(result.batch.resources.find(row => row.id === seeded.pending).dirPath,/^\/网盘快存\/\d{4}-\d\d-\d\d\/最终目录$/);
  assert.equal(result.batch.resources.find(row => row.id === seeded.saved).dirPath, '/网盘快存/2026-10-29/已保存的完整标题');
});
