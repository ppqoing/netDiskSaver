import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';
test('管理页真实数据库持久化、版本冲突保留草稿、关闭后重新打开', { timeout: 60000 }, async (t) => {
  const env = await launchFixture(t, { html: '<title>本地资源</title><article>magnet:?xt=urn:btih:0123456789012345678901234567890123456789</article>' });
  const source = await env.browser.newPage(); await source.goto(env.baseUrl);
  const windowId = await env.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].windowId, source.url());
  const manager = await env.browser.newPage();
  manager.on('pageerror', (error) => console.log('管理页异常:', error.message));
  await manager.evaluateOnNewDocument(() => { Object.defineProperty(window, 'documentPictureInPicture', { value: undefined }); });
  await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => document.querySelector('#window-select')?.options.length > 0); await manager.click('#create-batch');
  console.log('建立批次提示:', await manager.$eval('#message', (element) => element.textContent));
  await manager.waitForFunction(() => !document.querySelector('#scan').disabled); await manager.click('#scan');
  await manager.waitForSelector('.resource-card');
  assert.match(await manager.$eval('#pip-note', (el) => el.textContent), /普通/);
  const name = await manager.$('.group-fields input[name=name]'); await name.focus();
  await manager.keyboard.down('Control'); await manager.keyboard.press('KeyA'); await manager.keyboard.up('Control'); await manager.keyboard.type('编辑后资源');
  await manager.waitForFunction(() => document.querySelector('.group-actions .autosave-state').textContent.includes('已自动保存'));
  const id = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  await manager.close();
  const reopened = await env.browser.newPage(); await reopened.goto(env.origin + '/batch/manager.html?batchId=' + id);
  await reopened.waitForSelector('.resource-card');
  assert.equal(await reopened.$eval('.group-fields input[name=name]', (el) => el.value), '编辑后资源');
  // 第二个宿主修改同一条，首个宿主的输入草稿必须保留且不能覆盖新版本。
  const other = await env.browser.newPage(); await other.goto(env.origin + '/batch/manager.html?batchId=' + id); await other.waitForSelector('.resource-card');
  await reopened.$eval('input[name=name]', (input) => { input.value = '草稿保留'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  const changed = await other.evaluate(async (batchId) => {
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.get', batchId }); const row = batch.resources[0];
    return chrome.runtime.sendMessage({ type: 'batch.edit', batchId, resourceId: row.id, version: row.version, patch: { name: '另一页名称', archivePwd: '新备注' } });
  }, id); assert.equal(changed.ok, true);
  await reopened.bringToFront();
  await reopened.waitForFunction(() => document.querySelector('#message').textContent.includes('冲突'));
  assert.match(await reopened.$eval('input[name=name]', (element) => element.value), /草稿保留/);
  await reopened.locator('.group-actions button').click(); // 日志通知可能重绘按钮，重新定位后由真实点击撤销草稿。
  await reopened.waitForFunction(() => document.querySelector('.group-fields input[name=name]')?.value === '另一页名称');
  assert.equal(await reopened.evaluate(async () => { const dbs = await indexedDB.databases(); return dbs.some((db) => db.name === 'netdisk-saver-batch'); }), true);
  const handleRestored = await reopened.evaluate(async () => {
    const { createBatchStore } = await import('./store.js');
    const directory = await navigator.storage.getDirectory(); const handle = await directory.getFileHandle('fixture.txt', { create: true });
    await createBatchStore().setHandle('fixture', handle);
    const restored = await createBatchStore().getHandle('fixture'); return restored.isSameEntry(handle);
  });
  assert.equal(handleRestored, true);
  // 终止隔离配置中的扩展后台，重开管理页触发实际服务工作线程重建。
  const previousWorker = env.browser.targets().find((target) => target.type() === 'service_worker');
  // Puppeteer 的正式关闭方法同时脱离调试器，允许扩展后台真正停止。
  await env.worker.close();
  reopened.on('pageerror', (error) => console.log('后台重建后页面异常:', error.message));
  await reopened.reload();
  const renewedTarget = await env.browser.waitForTarget((target) => target.type() === 'service_worker' && target !== previousWorker);
  const renewedWorker = await renewedTarget.worker();
  console.log('重建后台就绪:', await renewedWorker.evaluate(() => ({ ready: true, url: location.href })));
  await reopened.waitForFunction(() => document.querySelector('.resource-card') || document.querySelector('#message').textContent);
  console.log('后台重建后提示:', await reopened.$eval('#message', (element) => element.textContent));
  await reopened.waitForSelector('.resource-card');
  assert.equal(await reopened.$eval('input[name=archivePwd]', (element) => element.value), '新备注');
});

test('控制台一键校验只读、间隔可保存，购买前必须确认积分提示', { timeout: 45000 }, async (t) => {
  const env = await launchFixture(t, { html: '<title>本地资源</title><article>magnet:?xt=urn:btih:0123456789012345678901234567890123456789</article>' });
  const source = await env.browser.newPage(); await source.goto(env.baseUrl);
  const windowId = await env.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].windowId, source.url());
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  assert.ok(await manager.$('#validate'), '应有独立一键校验按钮');
  assert.ok(await manager.$('#purchase'), '应有一键购买按钮');
  assert.equal(await manager.$eval('#delay-seconds', (element) => element.value), '5');
  await manager.$eval('#delay-seconds', (element) => { element.value = '0'; });
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#validate').disabled); await manager.click('#validate');
  await manager.waitForFunction(() => document.querySelector('.validation-result')?.textContent.includes('不支持在线校验'));
  await manager.waitForFunction(() => !document.querySelector('#purchase').disabled);
  const result = await manager.evaluate(async () => chrome.runtime.sendMessage({ type: 'batch.get', batchId: new URL(location.href).searchParams.get('batchId') }));
  assert.equal(result.batch.settings.delaySeconds, 0);
  assert.equal(result.batch.resources[0].status, 'pending_validation');
  assert.equal(result.batch.resources[0].fileStatus, 'none');
  const declined = new Promise((resolve) => manager.once('dialog', async (dialog) => { assert.match(dialog.message(), /积分/); await dialog.dismiss(); resolve(); }));
  await manager.click('#purchase'); await declined;
  assert.equal((await manager.evaluate(async (id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), result.batch.id)).batch.mode, 'validate');
});

test('切换历史批次同步该批次的间隔，应用规则不能覆盖成上个批次值', { timeout: 30000 }, async (t) => {
  const env = await launchFixture(t);
  const source = await env.browser.newPage(); await source.goto(env.baseUrl);
  const windowId = await env.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].windowId, source.url());
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  await manager.$eval('#delay-seconds', (element) => { element.value = '0'; }); await manager.click('#create-batch');
  await manager.waitForFunction(() => new URL(location.href).searchParams.has('batchId'));
  const firstId = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  await manager.$eval('#delay-seconds', (element) => { element.value = '60'; }); await manager.click('#create-batch');
  await manager.waitForFunction((id) => new URL(location.href).searchParams.get('batchId') !== id && document.querySelector('#history').options.length === 3, {}, firstId);
  await manager.select('#history', firstId); await manager.click('#load-history');
  await manager.waitForFunction((id) => new URL(location.href).searchParams.get('batchId') === id, {}, firstId);
  // 修改另一条规则，验证自动保存不会串用上个批次的间隔。
  await manager.select('#concurrency', '3');
  await manager.waitForFunction(() => document.querySelector('[data-autosave-key=settings]').textContent.includes('已自动保存'));
  const first = await manager.evaluate((id) => chrome.runtime.sendMessage({ type: 'batch.get', batchId: id }), firstId);
  assert.equal(first.batch.settings.delaySeconds, 0);
});
