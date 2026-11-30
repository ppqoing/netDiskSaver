import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('链接旁显示双文件结果，单条手动补写不重复、不影响其他链接且刷新保留', { timeout: 60000 }, async (t) => {
  const env = await launchFixture(t, { edge: true });
  const page = await env.browser.newPage(); await page.goto(env.origin + '/batch/manager.html');
  await page.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  const seeded = await page.evaluate(async () => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    let batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://fixture.test/post', title: '文件写入测试' }] });
    batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [{ url: 'https://mypikpak.com/s/first' }, { url: 'https://mypikpak.com/s/second' }, { url: 'https://pan.baidu.com/s/1cloud' }] });
    for (const row of batch.resources) { row.mode = row.platform === 'baidu' ? 'cloud' : 'local'; row.status = row.mode === 'local' ? 'local_saved' : 'cloud_saved'; row.fileStatus = 'pending'; }
    const store = createBatchStore(); await store.putBatch(batch);
    // 隔离浏览器的私有临时文件，使用真实 FileSystemFileHandle，不触碰用户文件。
    const directory = await navigator.storage.getDirectory();
    await store.setHandle('mapping', await directory.getFileHandle('mapping.txt', { create: true }));
    return { batchId: batch.id, firstId: batch.resources[0].id, secondId: batch.resources[1].id, cloudId: batch.resources[2].id };
  });
  await page.goto(env.origin + '/batch/manager.html?batchId=' + seeded.batchId);
  const card = '[data-resource-id="' + seeded.firstId + '"]'; // 定位首条，重复来源也不会串到其他资源。
  await page.waitForSelector(card);
  assert.equal(await page.$eval('#auto-file', element => element.checked), false);
  assert.ok(await page.$(card + ' .retry-file'), '已保存资源应有手动补写入口');
  // 每次状态回报都会刷新卡片，定位器等当前行稳定后再真实点击，避免持有已被替换的旧按钮。
  await page.locator(card + ' .retry-file').click();
  await page.waitForFunction(selector => document.querySelector(selector + ' [data-file-kind="mapping"]')?.textContent.includes('已保存') && document.querySelector(selector + ' [data-file-kind="other"]')?.textContent.includes('待选择/授权'), {}, card);
  const before = await page.evaluate(async ({ batchId, secondId }) => {
    const { createBatchStore } = await import('./store.js'); const store = createBatchStore();
    const text = await (await (await store.getHandle('mapping')).getFile()).text();
    const otherRow = (await store.getBatch(batchId)).resources.find(row => row.id === secondId);
    const directory = await navigator.storage.getDirectory();
    await store.setHandle('other', await directory.getFileHandle('other.txt', { create: true }));
    return { text, otherStatus: otherRow.fileStatus };
  }, seeded);
  assert.ok(before.text.includes('/first')); assert.equal(before.text.includes('/second'), false); assert.equal(before.otherStatus, 'pending');
  await page.locator(card + ' .retry-file').click();
  await page.waitForFunction(selector => document.querySelector(selector + ' [data-file-kind="other"]')?.textContent.includes('已保存'), {}, card);
  const after = await page.evaluate(async () => {
    const { createBatchStore } = await import('./store.js'); const store = createBatchStore();
    return { mapping: await (await (await store.getHandle('mapping')).getFile()).text(), other: await (await (await store.getHandle('other')).getFile()).text() };
  });
  assert.equal(after.mapping, before.text); assert.equal(after.other.trim().split('\n').length, 1);
  await page.reload(); await page.waitForSelector(card + ' [data-file-kind="other"]');
  assert.match(await page.$eval(card + ' [data-file-kind="mapping"]', element => element.textContent), /已保存/);
  assert.match(await page.$eval(card + ' [data-file-kind="other"]', element => element.textContent), /已保存/);
  assert.equal(await page.$eval(card + ' .retry-file', element => element.disabled), true);
  assert.equal(await page.$('[data-resource-id="' + seeded.cloudId + '"] [data-file-kind="other"]'), null);
  // 模拟原宿主写入中刷新，后台继续存活；关闭自动追加时也应能从链接旁手动恢复。
  await page.evaluate(async ({ batchId, cloudId }) => {
    const { createBatchStore } = await import('./store.js'); const store = createBatchStore();
    const tab = await chrome.tabs.getCurrent();
    await store.updateBatch(batchId, batch => {
      batch.fileLease = { owner: 'interrupted-host', tabId: tab.id, token: 'interrupted-token' };
      const row = batch.resources.find(item => item.id === cloudId);
      row.fileWrites = { mapping: { status: 'writing', line: '中断后补写的云端记录\n' } }; row.fileStatus = 'writing'; return batch;
    });
  }, seeded);
  await page.reload();
  const cloudCard = '[data-resource-id="' + seeded.cloudId + '"]'; // 云端行仍只写映射，不重放云端转存。
  await page.waitForSelector(cloudCard + ' .retry-file');
  assert.equal(await page.$eval(cloudCard + ' .retry-file', element => element.disabled), false, '中断记录不能永久禁用重试');
  page.once('dialog', dialog => dialog.accept());
  await page.locator(cloudCard + ' .retry-file').click();
  await page.waitForFunction(selector => document.querySelector(selector + ' [data-file-kind="mapping"]')?.textContent.includes('已保存'), {}, cloudCard);
  const recovered = await page.evaluate(async () => {
    const { createBatchStore } = await import('./store.js'); const store = createBatchStore();
    return await (await (await store.getHandle('mapping')).getFile()).text();
  });
  assert.equal(recovered, after.mapping + '中断后补写的云端记录\n');
});
