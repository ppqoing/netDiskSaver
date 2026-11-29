import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 正式扩展的真实置顶窗口；只访问本机夹具，不购买、不转存用户资源。
for (const edge of [false, true]) test(`${edge ? 'Edge' : 'Chrome'} 正式控制台置顶、跨标签编辑与关闭恢复`, { timeout: 60000 }, async (t) => {
  const env = await launchFixture(t, { edge, headless: false, html: '<title>批量浮窗测试</title><article>magnet:?xt=urn:btih:0123456789012345678901234567890123456789</article>' });
  const source = await env.browser.newPage(); await source.goto(env.baseUrl);
  const windowId = await env.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].windowId, source.url());
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#scan').disabled); await manager.click('#scan'); await manager.waitForSelector('.resource-card');
  const known = new Set(env.browser.targets());
  await manager.bringToFront(); await manager.click('#open-pip');
  await manager.waitForFunction(() => !!window.documentPictureInPicture?.window, { timeout: 10000 });
  const target = await env.browser.waitForTarget((item) => !known.has(item) && item.type() !== 'service_worker', { timeout: 10000 });
  const pip = await target.asPage(); await pip.waitForSelector('.resource-card');
  assert.ok(await manager.evaluate(async () => (await chrome.windows.getAll()).some((item) => item.alwaysOnTop)));
  await pip.click('input[name=name]'); await pip.keyboard.down('Control'); await pip.keyboard.press('KeyA'); await pip.keyboard.up('Control'); await pip.keyboard.type('浮窗中编辑');
  await pip.waitForFunction(() => document.querySelector('.group-actions .autosave-state').textContent.includes('已自动保存'));
  await source.bringToFront(); assert.equal(await pip.$eval('input[name=name]', (element) => element.value), '浮窗中编辑');
  const id = await manager.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  await pip.click('.row-actions button:nth-child(3)'); // 原帖跳转应复用已有来源标签。
  assert.equal(await manager.evaluate(async (url) => (await chrome.tabs.query({ url })).length, source.url()), 1);
  await manager.evaluate(() => documentPictureInPicture.window.close()); await manager.waitForSelector('.resource-card');
  assert.equal(await manager.$eval('input[name=name]', (element) => element.value), '浮窗中编辑');
  await manager.reload(); await manager.waitForSelector('.resource-card');
  assert.equal(await manager.$eval('input[name=name]', (element) => element.value), '浮窗中编辑');
  const nextTargets = new Set(env.browser.targets()); await manager.bringToFront(); await manager.click('#open-pip');
  const next = await env.browser.waitForTarget((item) => !nextTargets.has(item) && item.type() !== 'service_worker');
  const reopened = await next.asPage(); await reopened.waitForSelector('.resource-card');
  const closed = new Promise((resolve) => reopened.once('close', resolve));
  await manager.close();
  await Promise.race([closed, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('宿主关闭后浮窗没有退出')), 5000); timer.unref(); })]);
  assert.ok(reopened.isClosed());
  const result = await env.browser.newPage(); await result.goto(env.origin + '/batch/manager.html?batchId=' + id); await result.waitForSelector('.resource-card');
  assert.equal(await result.$eval('input[name=name]', (element) => element.value), '浮窗中编辑');
});
