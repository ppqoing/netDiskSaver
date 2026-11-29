import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 本机网页含 51 条链接，验证旧的 50 条分页不能拆开同一来源组。
async function setup(t) {
  const env = await launchFixture(t, { edge: true, handleRequest(request, response) {
    const first = request.url.startsWith('/one');
    const links = first ? Array.from({ length: 51 }, (_, index) => `https://pan.baidu.com/s/1Group${index}`) : ['https://pan.quark.cn/s/second'];
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>同名测试网页</title><article>解压密码：zip9 ' + links.map((url) => `<p><a href="${url}">资源</a></p>`).join('') + '</article>');
  } });
  const windowId = await env.worker.evaluate(async (base) => (await chrome.windows.create({ url: [base + '/one', base + '/two'], focused: false })).id, env.baseUrl);
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  await manager.click('#create-batch'); await manager.waitForFunction(() => !document.querySelector('#scan').disabled);
  return { ...env, manager };
}

// 输入事件只驱动正式界面的草稿，不绕过业务保存入口。
async function fill(page, selector, value) {
  await page.$eval(selector, (element, text) => { element.value = text; element.dispatchEvent(new Event('input', { bubbles: true })); }, value);
}

test('Edge 网页分组共用编辑、链接旁状态大小、新增编辑移除及刷新持久化', { timeout: 60000 }, async (t) => {
  const { manager } = await setup(t);
  await manager.click('#scan');
  await manager.waitForFunction(() => document.querySelector('#scope').textContent.includes('本轮处理结束'));
  assert.equal((await manager.$$('.resource-group')).length, 2, '同标题不同 URL 必须是两组');
  assert.equal(await manager.$eval('.resource-group', (group) => group.querySelectorAll('.resource-card').length), 51, '不能把第 51 条拆到另一页');
  const batchId = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  const groupId = await manager.$eval('.resource-group', (group) => group.dataset.groupId);
  const scope = `.resource-group[data-group-id="${groupId}"]`;
  await fill(manager, scope + ' input[name=name]', '共用名称');
  await fill(manager, scope + ' input[name=archivePwd]', '共用解压码');
  assert.equal(await manager.$(scope+' input[name=dirPath]'),null);
  await manager.waitForFunction((selector) => document.querySelector(selector + ' .group-actions .autosave-state').textContent.includes('已自动保存'), {}, scope);
  const saved = await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), batchId);
  assert.ok(saved.batch.resources.filter((row) => row.groupId === groupId).every((row) => row.name === '共用名称' && row.dirPath.endsWith('/共用名称') && row.archivePwd === '共用解压码'));
  // 固定只读校验边界的结果，验证状态/大小落在对应链接行，而不是组标题。
  await manager.evaluate(async ({ id, groupId }) => {
    const { createBatchStore } = await import('./store.js');
    await createBatchStore().updateBatch(id, (batch) => {
      const row = batch.resources.find((item) => item.groupId === groupId); // 并发扫描的入库顺序不是网页顺序。
      row.validation = { status: 'valid', message: '链接可用', checkedAt: '2026-10-30T00:00:00Z' };
      row.size = { bytes: '1073741824', status: 'complete', unknownCount: 0 };
      return batch;
    });
  }, { id: batchId, groupId });
  await manager.reload(); await manager.waitForSelector(scope + ' .resource-card .link-meta');
  assert.match(await manager.$eval(scope + ' .resource-card .link-meta', (element) => element.textContent), /链接可用/);
  assert.match(await manager.$eval(scope + ' .resource-card .link-meta', (element) => element.textContent), /1 GiB/);
  if (process.env.BATCH_GROUP_SCREENSHOT) {
    await manager.$eval(scope, (element) => element.scrollIntoView({ block: 'start' }));
    await manager.screenshot({ path: process.env.BATCH_GROUP_SCREENSHOT }); // 可选生成本机测试界面用于视觉核对。
  }
  await manager.click(scope + ' .new-link');
  await fill(manager, scope + ' .add-link-form input[name=url]', 'https://mypikpak.com/s/manualLink');
  await fill(manager, scope + ' .add-link-form input[name=pwd]', '2468');
  await manager.select(scope + ' .add-link-form select[name=mode]', 'local');
  await manager.click(scope + ' .add-link');
  await manager.waitForFunction((selector) => document.querySelector(selector).querySelectorAll('.resource-card').length === 52, {}, scope);
  const rowSelector = scope + ' .resource-card:last-of-type'; // 新链接排列在该组列表末尾。
  await fill(manager, rowSelector + ' input[name=pwd]', '1357');
  await manager.waitForFunction(async (id) => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.resources.some((row) => row.pwd === '1357'), {}, batchId);
  await manager.locator(rowSelector + ' .remove-row').click(); // 保存后的异步重绘会替换节点，定位器重新解析当前按钮。
  await manager.waitForFunction((selector) => document.querySelector(selector).querySelectorAll('.resource-card').length === 51, {}, scope);
  await manager.reload(); await manager.waitForSelector(scope);
  assert.equal(await manager.$eval(scope + ' input[name=name]', (element) => element.value), '共用名称');
  assert.equal(await manager.$eval(scope, (group) => group.querySelectorAll('.resource-card').length), 51);
});

test('批次删除入口可见，取消不删除，删除所选历史不影响当前批次', { timeout: 45000 }, async (t) => {
  const { manager } = await setup(t);
  assert.equal(await manager.$eval('#delete-batch', (element) => element.getClientRects().length > 0), true, '删除入口不能藏在折叠区');
  const firstId = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  await manager.click('#create-batch');
  await manager.waitForFunction((id) => new URL(location.href).searchParams.get('batchId') !== id && document.querySelector('#history').options.length === 3, {}, firstId);
  const secondId = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  await manager.select('#history', firstId);
  const decline = new Promise((resolve) => manager.once('dialog', async (dialog) => { await dialog.dismiss(); resolve(); }));
  await manager.click('#delete-history'); await decline;
  assert.equal((await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), firstId)).ok, true);
  const confirm = new Promise((resolve) => manager.once('dialog', async (dialog) => { assert.match(dialog.message(), /不删除网盘/); await dialog.accept(); resolve(); }));
  await manager.click('#delete-history'); await confirm;
  await manager.waitForFunction(() => document.querySelector('#history').options.length === 2);
  assert.equal(await manager.evaluate(() => new URL(location.href).searchParams.get('batchId')), secondId);
  assert.equal((await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), firstId)).ok, false);
  const removeCurrent = new Promise((resolve) => manager.once('dialog', async (dialog) => { await dialog.accept(); resolve(); }));
  await manager.click('#delete-batch'); await removeCurrent;
  await manager.waitForFunction(() => !new URL(location.href).searchParams.has('batchId') && document.querySelector('#history').options.length === 1);
  assert.equal(await manager.$eval('#purchase', (element) => element.disabled), true);
});
