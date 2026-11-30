import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 使用正式管理页、后台和本机网页；不访问真实网盘或扣除站点积分。
async function setup(t, count = 1) {
  const env = await launchFixture(t, { edge: true, html: '<title>控制台测试资源</title><article>magnet:?xt=urn:btih:0123456789012345678901234567890123456789</article>' });
  const windowId = await env.worker.evaluate(async ({ base, count }) => (await chrome.windows.create({ url: Array.from({ length: count }, (_, index) => base + '/?page=' + index), focused: false })).id, { base: env.baseUrl, count });
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#scan').disabled);
  return { ...env, manager, windowId };
}

test('修改后直接开始会先自动保存，空新增框不阻塞，完成后可删除组', { timeout: 45000 }, async (t) => {
  const { manager } = await setup(t); await manager.click('#scan');
  await manager.waitForFunction(() => document.querySelector('#scope').textContent.includes('本轮处理结束'));
  await manager.click('.new-link');
  await manager.$eval('.group-fields input[name=name]', (input) => { input.value = '无需手动保存'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  await manager.click('#start');
  await manager.waitForFunction(async () => {
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.get', batchId: new URL(location.href).searchParams.get('batchId') });
    return batch.status === 'completed' && batch.resources[0]?.status === 'local_saved' && batch.resources[0].name === '无需手动保存';
  }, { timeout: 6000 });
  if (process.env.CONSOLE_SCREENSHOT) await manager.screenshot({ path: process.env.CONSOLE_SCREENSHOT, fullPage: true }); // 可选保存当前正式界面用于布局核对。
  const confirm = new Promise((resolve) => manager.once('dialog', async (dialog) => { assert.match(dialog.message(), /不删除网盘/); await dialog.accept(); resolve(); }));
  await manager.locator('.remove-group').click(); await confirm;
  await manager.waitForFunction(() => document.querySelectorAll('.resource-group').length === 0);
  await manager.reload(); await manager.waitForFunction(() => document.querySelector('#scope').textContent.includes('快照 0 页'));
  assert.equal((await manager.$$('.resource-group')).length, 0);
});

test('全部网页组在同页可见，迅雷开关自动保存', { timeout: 45000 }, async (t) => {
  const { manager } = await setup(t, 25);
  assert.equal((await manager.$$('.resource-group')).length, 25);
  assert.equal(await manager.$eval('#xunlei-local', (input) => input.checked), true);
  await manager.click('#xunlei-local');
  await manager.waitForFunction(async () => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: new URL(location.href).searchParams.get('batchId') })).batch.settings.xunleiLocal === false);
  await manager.waitForFunction(() => document.querySelector('[data-autosave-key=settings]').textContent.includes('已自动保存'));
  await manager.reload(); await manager.waitForFunction(() => document.querySelectorAll('.resource-group').length === 25);
  assert.equal(await manager.$eval('#xunlei-local', (input) => input.checked), false);
});

test('打开原网页激活另一个休眠副本，不重复开页', { timeout: 45000 }, async (t) => {
  const { manager, worker, baseUrl, windowId } = await setup(t);
  const duplicate = await worker.evaluate(async ({ url, windowId }) => {
    const original = (await chrome.tabs.query({ windowId }))[0];
    const other = await chrome.tabs.create({ windowId, url, active: false });
    for (let count = 0; count < 100; count++) { if ((await chrome.tabs.get(other.id)).url === url) break; await new Promise((resolve) => setTimeout(resolve, 20)); }
    await chrome.tabs.remove(original.id); await chrome.tabs.update(other.id, { active: false });
    // 保留一个活动页，确保目标可以真正被丢弃。
    await chrome.tabs.create({ windowId, url: 'about:blank', active: true }); const discarded = await chrome.tabs.discard(other.id);
    // 提醒窗口可以在参照页消失时自行关闭；要核验的是普通窗口内的网页身份和数量。
    return { id: discarded.id, total: (await chrome.tabs.query({ windowType: 'normal' })).length };
  }, { url: baseUrl + '/?page=0', windowId });
  await manager.click('.open-source');
  await manager.waitForFunction(async (url) => (await chrome.tabs.query({})).some((tab) => (tab.pendingUrl || tab.url) === url && tab.active), {}, baseUrl + '/?page=0');
  const result = await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({ windowType: 'normal' });
    return { matches: tabs.filter(t => (t.pendingUrl || t.url) === url).map(t => ({ id: t.id, active: t.active })), total: tabs.length };
  }, baseUrl + '/?page=0');
  assert.deepEqual(result.matches, [{ id: duplicate.id, active: true }]); assert.equal(result.total, duplicate.total);
});

test('日志区显示自动保存失败位置，刷新后保留且不泄漏密码', { timeout: 45000 }, async (t) => {
  const { manager } = await setup(t); await manager.click('#scan');
  await manager.waitForFunction(() => document.querySelector('#scope').textContent.includes('本轮处理结束'));
  assert.ok(await manager.$('#activity-log'), '需要可见的日志输出区');
  await manager.$eval('.resource-card input[name=pwd]',input=>{input.value='SECRET123';input.dispatchEvent(new Event('input',{bubbles:true}));});
  await manager.$eval('.resource-card input[name=url]', (input) => { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); });
  await manager.waitForFunction(() => document.querySelector('#activity-log').textContent.includes('请填写链接'));
  assert.doesNotMatch(await manager.$eval('#activity-log', (element) => element.textContent), /SECRET123/);
  await manager.select('#log-level', 'error');
  assert.match(await manager.$eval('#activity-log', (element) => element.textContent), /错误/);
  await manager.click('.resource-card .row-actions button'); // 撤销无效输入后再刷新。
  await manager.reload(); await manager.waitForSelector('.resource-card');
  await manager.waitForFunction(() => document.querySelector('#activity-log').textContent.includes('自动保存'));
});
