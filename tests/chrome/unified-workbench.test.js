import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';

// 用真实管理页、同源子页与后台数据库验证交互；不发起账号查询、购买或网盘操作。
for (const edge of [false, true]) test(`${edge ? 'Edge' : 'Chrome'} 综合工作台：三处导航保留批次，旧配置入口可用`, { timeout: 60000 }, async t => {
  const env = await launchFixture(t, { edge, panelDomains: ['127.0.0.1'] }); const page = await env.browser.newPage();
  await page.goto(env.origin + '/batch/manager.html'); await page.waitForFunction(() => !document.querySelector('#create-batch')?.disabled);
  assert.ok(await page.$('[data-view="dedup"]'), '工作台应有独立云端去重入口');
  if (!edge && process.env.WORKBENCH_QA_DIR) await page.screenshot({path:join(process.env.WORKBENCH_QA_DIR,'workbench.png')}); // 可选存档隔离环境的真实渲染，用于视觉验收。
  await page.click('#create-batch'); await page.waitForFunction(() => new URL(location.href).searchParams.has('batchId'));
  const id = await page.evaluate(() => new URL(location.href).searchParams.get('batchId'));
  await page.evaluate(() => { window.originalConsole = document.querySelector('#console'); });
  await page.click('[data-view="settings"]'); await page.waitForFunction(() => document.querySelector('#settings-frame')?.contentDocument?.querySelector('#shortcut'));
  await page.click('[data-view="dedup"]'); await page.waitForFunction(() => document.querySelector('#dedup-frame')?.contentDocument?.querySelector('#start-scan'));
  const dashboard = page.frames().find(frame => frame.url().endsWith('/dedup/dashboard/index.html'));
  assert.equal((await dashboard.evaluate(() => chrome.runtime.sendMessage({ type: 'dedup.command', command: 'GET_STATE' }))).ok, true, '真实去重子页能够读取隔离存储');
  if (!edge && process.env.WORKBENCH_QA_DIR) {
    await page.screenshot({path:join(process.env.WORKBENCH_QA_DIR,'dedup.png')});
    await page.setViewport({width:390,height:844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), '窄屏导航不可把页面撑出视口');
    await page.setViewport({width:1200,height:800});
  }
  // 从另一个真实窗口的网页进入工作台；不要改写来源窗或正在审核的批次身份。
  const remote = await env.worker.evaluate(async url => { const win = await chrome.windows.create({url,focused:false}); return win.id; }, env.baseUrl);
  const source = await (await env.browser.waitForTarget(target => target.url() === env.baseUrl + '/')).page();
  await source.waitForSelector('#netdisk-saver-host');
  await source.click('pierce/#ns-launcher');
  const batchButton = await source.$eval('#netdisk-saver-host', host => {
    const rect = host.shadowRoot.querySelector('#ns-batch').getBoundingClientRect(); // 标题上的按钮必须保持鼠标可点击。
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await source.mouse.click(batchButton.x, batchButton.y);
  await page.waitForFunction(win => !document.querySelector('#batch-view').hidden && Number(document.querySelector('#window-select').value) === win, {}, remote);
  const count = await env.worker.evaluate(async () => (await chrome.tabs.query({})).filter(tab => (tab.pendingUrl || tab.url || '').split('?')[0] === chrome.runtime.getURL('batch/manager.html')).length);
  assert.equal(count, 1);
  await page.click('[data-view="batch"]'); assert.equal(await page.evaluate(() => window.originalConsole === document.querySelector('#console') && !document.querySelector('#start').disabled), true);
  assert.equal(await page.evaluate(() => new URL(location.href).searchParams.get('batchId')), id);
  const denied = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'dedup.command', command: 'GET_STATE' }));
  assert.equal(denied.code, 'forbidden-sender', '只有去重管理子页可调用去重命令');
  await page.close(); const reopen = await env.browser.newPage(); await reopen.goto(env.origin + '/options/options.html');
  await reopen.waitForFunction(() => location.pathname === '/batch/manager.html' && document.querySelector('#settings-frame')?.contentDocument?.querySelector('#rootpath'));
  await reopen.click('[data-view="batch"]'); await reopen.waitForFunction(expected => new URL(location.href).searchParams.get('batchId') === expected, {}, id);
});
