import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 在另一个真实窗口选副本、保留睡眠页并模拟扫描后跳转，验证弹窗数量和最终标签身份。
test('Edge 跨窗口清理：不唤醒休眠页、尊重取消勾选、跳过已跳转副本', { timeout: 40000 }, async t => {
  const env = await launchFixture(t, { edge: true, root: process.env.TAB_GUARD_TEST_EXTENSION_DIR });
  const url = env.baseUrl + '/same', manager = await env.browser.newPage();
  const unrelated = await env.browser.newPage(); await unrelated.goto(url);
  const ids = await env.worker.evaluate(async url => {
    const win = await chrome.windows.create({ url, focused: false });
    const copies = [];
    for (let i = 0; i < 3; i++) copies.push((await chrome.tabs.create({ windowId: win.id, url, active: false })).id);
    return { windowId: win.id, keeper: win.tabs[0].id, copies };
  }, url);
  await manager.goto(env.origin + '/batch/manager.html?view=tabs');
  await manager.bringToFront(); // 用户是在可见的工作台里操作；后台页的指针点击会等浏览器绘制。
  const frame = await (await manager.waitForSelector('#tabs-frame')).contentFrame();
  await frame.waitForSelector('#scan:enabled'); await frame.select('#window', String(ids.windowId));
  await manager.waitForFunction(async ids => (await Promise.all(ids.map(id => chrome.tabs.get(id)))).every(t => t.status === 'complete'), {}, ids.copies);
  const [beforeDiscard, moved, closing] = ids.copies;
  // Edge 可在丢弃时为同一页更换编号，预览使用浏览器实际返回的新编号。
  const sleeping = await env.worker.evaluate(async id => (await chrome.tabs.discard(id)).id, beforeDiscard);
  await frame.click('#scan'); await frame.waitForSelector('input[data-copy="' + sleeping + '"]');
  const tab = id => env.worker.evaluate(id => chrome.tabs.get(id).catch(() => null), id);
  assert.equal((await tab(sleeping)).discarded, true);
  await frame.click('input[data-copy="' + sleeping + '"]'); // 未勾选的休眠页必须原样留下。
  await env.worker.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: moved, url: url + '?other=1' });
  await manager.waitForFunction(async id => (await chrome.tabs.get(id)).url.includes('?other=1'), {}, moved);
  await manager.bringToFront(); manager.once('dialog', d => d.accept()); await frame.click('#close-selected');
  await frame.waitForFunction(() => document.querySelector('#result').textContent.includes('已关闭 1 个，跳过 1 个'));
  assert.equal(await tab(closing), null); assert.equal((await tab(sleeping)).discarded, true);
  assert.ok(await tab(moved)); assert.ok(await tab(ids.keeper)); assert.equal(unrelated.isClosed(), false);
});
