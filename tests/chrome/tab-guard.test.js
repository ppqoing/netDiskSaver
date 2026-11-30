import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 对话框在浏览器顶层，外围宿主可能本来就是零高度；等宿主实际移除，才能证明决定已执行完。
const waitForDismissal = page => page.waitForFunction(() => !document.getElementById('edge-tab-guard-host'), {polling:50});

// 使用临时浏览器配置和本机网页，实际从工作台操作，不读写用户的任何标签。
for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + '：实时提醒保留或只关闭新页、手动预览并清理同网址副本', { timeout: 60000 }, async t => {
  const env = await launchFixture(t, { edge, root: process.env.TAB_GUARD_TEST_EXTENSION_DIR, handleRequest(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>' + (req.url.startsWith('/host') ? '来源页面' : '测试文章') + '</title>测试网页');
  } });
  const host = await env.browser.newPage(); await host.goto(env.baseUrl + '/host');
  const article = env.baseUrl + '/post?q=1#part', old = await env.browser.newPage(); await old.goto(article);
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?view=settings');
  const frame = async selector => { const el = await manager.waitForSelector(selector); return el.contentFrame(); };
  const settings = await frame('#settings-frame'); await settings.waitForSelector('#tab-guard-enabled:enabled');
  assert.equal(await settings.$eval('#tab-guard-enabled', el => el.checked), true);
  assert.equal(await settings.$eval('#tab-guard-silent', el => el.checked), false);
  const sourceId = await env.worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, host.url());
  const openCopy = url => env.worker.evaluate(({ url, openerTabId }) => chrome.tabs.create({ url, openerTabId, active: false }).then(t => t.id), { url, openerTabId: sourceId });
  const exists = id => env.worker.evaluate(async id => !!await chrome.tabs.get(id).catch(() => null), id);
  const first = await openCopy(article);
  // 失败时保留本地夹具的标签事件与会话记录，区分未匹配、宿主不可达和确认界面加载失败。
  await host.waitForSelector('#edge-tab-guard-host', { timeout: 6000 }).catch(async error => {
    t.diagnostic(JSON.stringify(await env.worker.evaluate(async () => ({ state: await chrome.storage.session.get('workbench.tabGuard.session'),
      tabs: (await chrome.tabs.query({})).map(({ id, windowId, openerTabId, url, status }) => ({ id, windowId, openerTabId, url, status })) }))));
    throw error;
  });
  await host.bringToFront();
  assert.equal(await host.$eval('#edge-tab-guard-host', el => el.shadowRoot), null, '来源网页读不到其他标签的数据');
  await host.keyboard.press('Escape'); await waitForDismissal(host); assert.ok(await exists(first));
  const second = await openCopy(article); await host.waitForSelector('#edge-tab-guard-host'); await host.bringToFront();
  await host.keyboard.press('Tab'); await host.keyboard.press('Enter');
  await waitForDismissal(host); assert.equal(await exists(second), false);
  // 前台无来源的打开走独立确认页；检查真实确认页可读取令牌，保留不误关网页。
  const popupTarget = env.browser.waitForTarget(t => t.url().startsWith(env.origin + '/edge-tab-guard/confirm/confirm.html#'));
  const foreground = await env.worker.evaluate(url => chrome.tabs.create({ url, active: true }).then(t => t.id), article);
  const popup = await (await popupTarget).page(); await popup.waitForSelector('#close:enabled'); await popup.click('#keep');
  assert.ok(await exists(foreground));
  await manager.bringToFront(); await settings.click('#tab-guard-enabled');
  await settings.waitForFunction(() => document.querySelector('#tab-guard-status').textContent.includes('已关闭'));
  const unique = await openCopy(article.replace('q=1', 'q=2'));
  await manager.click('#tab-tabs');
  const cleanup = await frame('#tabs-frame'); await cleanup.waitForSelector('#scan:enabled'); await cleanup.click('#scan');
  await cleanup.waitForSelector('input[data-copy]:checked');
  assert.equal(await cleanup.$$eval('input[data-copy]:checked', nodes => nodes.length), 2, '只列完整网址相同的副本');
  manager.once('dialog', dialog => dialog.dismiss()); await cleanup.click('#close-selected');
  assert.ok(await exists(first)); assert.ok(await exists(foreground));
  manager.once('dialog', dialog => dialog.accept()); await cleanup.click('#close-selected');
  await cleanup.waitForFunction(() => document.querySelector('#result').textContent.includes('已关闭 2'));
  assert.equal(await exists(first), false); assert.equal(await exists(foreground), false); assert.ok(await exists(unique));
  assert.equal(old.isClosed(), false); assert.equal(host.isClosed(), false);
});

// 真正退出并重启同一临时浏览器配置：普通网页的新开副本恢复为询问，不只检查复选框外观。
for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + '：静默只关新副本，浏览器重启后自动恢复提醒', {timeout:60000}, async t => {
  let env = await launchFixture(t, { edge, root: process.env.TAB_GUARD_TEST_EXTENSION_DIR,
    handleRequest(req, res) { res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); res.end('<title>' + (req.url === '/source' ? '来源' : '资源') + '</title>'); } });
  // 从真实管理入口读取设置；来源页、保留页各有固定身份。
  async function setup() {
    const host = await env.browser.newPage(); await host.goto(env.baseUrl + '/source');
    const original = await env.browser.newPage(); await original.goto(env.baseUrl + '/original');
    const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html?view=settings');
    const frame = await (await manager.waitForSelector('#settings-frame')).contentFrame();
    await frame.waitForSelector('#tab-guard-enabled:enabled');
    const open = suffix => manager.evaluate(async ({host,address}) => {
      const source = (await chrome.tabs.query({})).find(tab => tab.url === host);
      return (await chrome.tabs.create({url:address, active:false, openerTabId:source.id})).id;
    }, {host:host.url(),address:env.baseUrl + suffix});
    return { host, original, manager, frame, open };
  }
  const first = await setup(); await first.frame.click('#tab-guard-silent');
  await first.frame.waitForFunction(() => document.querySelector('#tab-guard-silent:enabled')?.checked);
  const duplicate = await first.open('/original');
  await first.manager.waitForFunction(async id => !await chrome.tabs.get(id).catch(() => null), {polling:75}, duplicate);
  assert.equal(first.original.isClosed(), false); assert.equal(await first.host.$('#edge-tab-guard-host'), null);
  // 等页面加载完成并让守卫处理完事件；同标题不同地址不能打扰来源页。
  const different = await first.open('/original?another=1');
  await first.manager.waitForFunction(async id=>(await chrome.tabs.get(id)).status==='complete',{},different);
  assert.equal(await first.host.$('#edge-tab-guard-host'),null);
  assert.ok(await first.manager.evaluate(id => chrome.tabs.get(id), different));
  await first.manager.evaluate(() => chrome.storage.local.set({testRestartMarker:'仍是同一份配置'}));
  env = await env.restart();
  const second = await setup();
  assert.equal(await second.manager.evaluate(async () => (await chrome.storage.local.get('testRestartMarker')).testRestartMarker), '仍是同一份配置');
  assert.equal(await second.frame.$eval('#tab-guard-enabled', el=>el.checked), true);
  assert.equal(await second.frame.$eval('#tab-guard-silent', el=>el.checked), false);
  const kept = await second.open('/original');
  await second.host.waitForSelector('#edge-tab-guard-host'); await second.host.bringToFront(); await second.host.keyboard.press('Escape');
  await waitForDismissal(second.host);
  assert.ok(await second.manager.evaluate(id=>chrome.tabs.get(id), kept)); assert.equal(second.original.isClosed(), false);
});
