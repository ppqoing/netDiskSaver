import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 真鼠标命中组件中心，防止隐藏节点的程序点击掩盖遮挡问题。
async function point(page, selector) {
  return page.$eval('#netdisk-saver-host', (host, query) => {
    const rect = host.shadowRoot.querySelector(query).getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, selector);
}
async function click(page, selector) {
  const target = await point(page, selector);
  await page.mouse.click(target.x, target.y);
}

for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + ' 默认小图标，显式展开保留草稿，拖动停靠不误开', async t => {
  const env = await launchFixture(t, { edge, panelDomains: ['127.0.0.1'], html: '<input id="editor"><script>editor.focus()</script><article>https://mypikpak.com/s/demo</article>' });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl); await page.waitForSelector('#netdisk-saver-host');
  const initial = await page.$eval('#netdisk-saver-host', host => ({
    hidden: host.shadowRoot.querySelector('#ns-panel').hidden,
    launcher: !!host.shadowRoot.querySelector('#ns-launcher'),
    width: host.getBoundingClientRect().width, focus: document.activeElement.id,
    link: host.shadowRoot.querySelector('.ns-link-input').value,
  }));
  assert.equal(initial.hidden, true, '匹配域名首次加载只显示小图标');
  assert.equal(initial.launcher, true); assert.ok(initial.width <= 56);
  assert.equal(initial.focus, 'editor'); assert.equal(initial.link, '');
  const start = await point(page, '#ns-launcher');
  await page.mouse.move(start.x, start.y); await page.mouse.down();
  await page.mouse.move(start.x, start.y + 140, { steps: 6 }); await page.mouse.up();
  assert.ok(await page.$eval('#netdisk-saver-host', host => host.shadowRoot.querySelector('#ns-panel').hidden), '拖动不得误展开');
  const moved = await point(page, '#ns-launcher'); assert.ok(moved.y > start.y + 130);
  await page.reload(); await page.waitForSelector('#netdisk-saver-host');
  assert.ok(Math.abs((await point(page, '#ns-launcher')).y - moved.y) < 2, '刷新保留图标位置');
  await click(page, '#ns-launcher');
  assert.equal(await page.$eval('#netdisk-saver-host', host => host.shadowRoot.querySelector('#ns-panel').hidden), false);
  await page.keyboard.type('草稿');
  await click(page, '#ns-collapse');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'editor');
  await click(page, '#ns-launcher');
  assert.equal(await page.$eval('#netdisk-saver-host', host => host.shadowRoot.querySelector('.ns-link-input').value), '草稿');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'editor');
  await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
  assert.equal(await page.$eval('#netdisk-saver-host', host => host.shadowRoot.querySelector('#ns-panel').hidden), false, '图标支持键盘展开');
  await page.keyboard.press('Escape');
  await page.keyboard.down('Alt'); await page.keyboard.press('q'); await page.keyboard.up('Alt');
  assert.equal(await page.$eval('#netdisk-saver-host', host => host.shadowRoot.querySelector('#ns-panel').hidden), false);
  await page.reload(); await page.waitForSelector('#netdisk-saver-host');
  assert.ok(await page.$eval('#netdisk-saver-host', host => host.shadowRoot.querySelector('#ns-panel').hidden), '普通刷新恢复小图标');
});
