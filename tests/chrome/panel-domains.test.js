import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

const hostSelector = '#netdisk-saver-host'; // 只观察网页实际挂载的组件。

test('普通 HTTP 子域可配置，通配规则不会使同一窗口的另一域名显示', async t => {
  const env = await launchFixture(t);
  await env.worker.evaluate(() => chrome.storage.local.set({ settings: { panelDomains: ['*.docs.panel.test'] } }));
  const pages = await Promise.all([env.browser.newPage(), env.browser.newPage()]);
  await Promise.all(pages.map((page, i) => page.goto(env.baseUrl.replace('127.0.0.1', ['a.docs.panel.test', 'other.panel.test'][i]))));
  const replies = await Promise.all(pages.map(page => tabMessage(env, page, { type: 'batch.openSinglePanel' })));
  assert.deepEqual(replies.map(result => result.ok), [true, false]);
  assert.ok(await pages[0].$(hostSelector)); assert.equal(await pages[1].$(hostSelector), null);
});

// 通过后台向已加载的标签页发送生产消息；网页本身没有扩展权限。
async function tabMessage(env, page, message) {
  return env.worker.evaluate(async (url, value) => {
    const [tab] = await chrome.tabs.query({ url });
    return chrome.tabs.sendMessage(tab.id, value);
  }, page.url(), message);
}

// 走工作台的真实设置入口，兼顾用户正在浏览的其他标签页。
async function settingsPage(env) {
  const page = await env.browser.newPage();
  await page.goto(env.origin + '/options/options.html');
  await page.waitForFunction(() => document.querySelector('#settings-frame')?.contentDocument?.querySelector('#rootpath')?.value);
  return page.frames().find(frame => frame.url().endsWith('/options/settings.html'));
}

// 保存后等明确反馈，区分写入成功和格式校验失败。
async function saveDomains(frame, text, expected) {
  await frame.$eval('#panel-domains', (el, value) => { el.value = value; el.dispatchEvent(new Event('input')); }, text);
  await frame.click('#save');
  await frame.waitForFunction(value => document.querySelector('#save-status').textContent.includes(value), {}, expected);
}

// 取实际面板边框和可拖动标题的中心，避免把按钮程序点击误当作真实拖动。
async function geometry(page) {
  return page.$eval(hostSelector, host => {
    const rect = host.shadowRoot.querySelector('#ns-panel').getBoundingClientRect();
    const handle = host.shadowRoot.querySelector('.ns-title').getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, right: rect.right, x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  });
}

for (const edge of [false, true]) {
  const browser = edge ? 'Edge' : 'Chrome'; // 两种实际浏览器独立配置、无账号。
  test(browser + ' 默认隐藏、批量提取仍可用；设置增删域名实时作用于原网页', async t => {
    const env = await launchFixture(t, { edge, html: '<main>https://pan.baidu.com/s/1fixture</main><input id="edit">' });
    const pages = await Promise.all([env.browser.newPage(), env.browser.newPage()]);
    await Promise.all(pages.map((page, i) => page.goto(env.baseUrl + '/page-' + i)));
    const extract = await tabMessage(env, pages[0], { type: 'batch.extract', token: 'domain-test' });
    assert.equal(extract.extraction.links[0].url, 'https://pan.baidu.com/s/1fixture');
    const open = () => tabMessage(env, pages[0], { type: 'batch.openSinglePanel' });
    assert.equal((await open()).ok, false, '未配置的域名不能通过工作台强制唤出面板');
    await pages[0].focus('#edit');
    await pages[0].keyboard.down('Alt'); await pages[0].keyboard.press('q'); await pages[0].keyboard.up('Alt');
    assert.equal(await pages[0].evaluate(() => document.activeElement.id), 'edit');
    assert.equal(await pages[0].$(hostSelector), null);

    const frame = await settingsPage(env);
    assert.equal(await frame.$eval('#panel-domains', el => el.value), '');
    await saveDomains(frame, 'example.com', '已保存');
    assert.equal((await open()).ok, false, '有规则也不能显示在无关域名上');
    await saveDomains(frame, '127.0.0.1', '已保存');
    await Promise.all(pages.map(page => page.waitForSelector(hostSelector)));
    await pages[0].$eval(hostSelector, el => { el.shadowRoot.querySelector('#ns-name').value = '临时草稿'; });
    await saveDomains(frame, '127.0.0.1\n*', '第 2 行');
    assert.deepEqual(await env.worker.evaluate(async () => (await chrome.storage.local.get('settings')).settings.panelDomains), ['127.0.0.1']);
    await saveDomains(frame, '', '已保存');
    await Promise.all(pages.map(page => page.waitForSelector(hostSelector, { hidden: true })));
    assert.equal((await open()).ok, false);
    await saveDomains(frame, '127.0.0.1', '已保存');
    await pages[0].waitForSelector(hostSelector);
    assert.equal(await pages[0].$eval(hostSelector, el => el.shadowRoot.querySelector('#ns-name').value), '临时草稿');
  });

  test(browser + ' 右侧标题用鼠标上下拖动、松手后记住位置并保持在可视范围', async t => {
    const env = await launchFixture(t, { edge });
    await env.worker.evaluate(() => chrome.storage.local.set({ settings: { panelDomains: ['127.0.0.1'] } }));
    const page = await env.browser.newPage();
    await page.setViewport({ width: 1080, height: 930 }); await page.goto(env.baseUrl); await page.waitForSelector(hostSelector);
    await page.click('pierce/#ns-launcher');
    const from = await geometry(page);
    await page.mouse.move(from.x, from.y); await page.mouse.down();
    await page.mouse.move(from.x - 150, from.y + 85, {steps: 4}); await page.mouse.up();
    const moved = await geometry(page);
    assert.ok(Math.abs(moved.top - from.top - 85) <= 1, '标题应跟随鼠标向下移动 85 像素');
    assert.equal(moved.right, from.right, '横向拖动不得改变右侧停靠');
    await page.reload(); await page.waitForSelector(hostSelector);
    await page.click('pierce/#ns-launcher');
    const restored = await geometry(page);
    assert.ok(Math.abs(restored.top - moved.top) <= 1, '刷新应恢复拖动位置');
    await page.mouse.move(restored.x, restored.y); await page.mouse.down(); await page.mouse.move(restored.x, 1); await page.mouse.up();
    const upper = await geometry(page); assert.ok(upper.top >= 0 && upper.top < 16);
    await page.mouse.move(upper.x, upper.y); await page.mouse.down(); await page.mouse.move(upper.x, 929); await page.mouse.up();
    const lower = await geometry(page); assert.ok(lower.bottom <= 930 && lower.bottom > 914);
    await page.setViewport({ width: 860, height: 550 });
    await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').getBoundingClientRect().bottom <= innerHeight);
  });
}
