import test from 'node:test';
import assert from 'node:assert/strict';
import {launchFixture} from './helpers/batch-browser.js';

test('在工作台维护名称库：两个入口、搜索、取消删除、同步备份和新批次匹配', {timeout:55000}, async t => {
  const env = await launchFixture(t, {edge:true, root:process.env.NETDISK_TEST_EXTENSION_DIR,
    html:'<title>秋日摄影 第三期</title><article>https://pan.quark.cn/s/testphoto</article>'});
  const source = await env.browser.newPage(); await source.goto(env.baseUrl);
  const windowId = await env.worker.evaluate(async url => (await chrome.tabs.query({url}))[0].windowId, source.url());
  await env.worker.evaluate(() => chrome.storage.local.set({resourceNames:['旧称', '藏书']}));
  const page = await env.browser.newPage();
  await page.goto(env.origin + '/batch/manager.html?view=settings&windowId=' + windowId);
  assert.ok(await page.$('#tab-names'), '工作台应能直接进入资源名库编辑页面');
  const settings = await (await page.waitForSelector('#settings-frame[src]')).contentFrame();
  await settings.waitForSelector('#open-name-library'); await settings.click('#open-name-library');
  await page.waitForFunction(() => document.querySelector('#tab-names').getAttribute('aria-current') === 'page');
  const editor = await (await page.waitForSelector('#names-frame[src]')).contentFrame();
  const rows = () => editor.$$eval('#library-list li .entry-name', items => items.map(item => item.textContent));
  await editor.waitForSelector('#library-list li');
  assert.deepEqual(await rows(), ['旧称', '藏书']);
  await editor.type('#name-value', '待删除'); await editor.click('#save-name');
  await editor.waitForFunction(() => document.querySelectorAll('#library-list li').length === 3);
  await editor.type('#name-search', '旧称'); assert.deepEqual(await rows(), ['旧称']);
  await editor.click('#library-list [data-action=rename]');
  await editor.locator('#name-value').fill('秋日摄影');
  await settings.evaluate(async () => (await import('/workbench/resource-config.js')).resourceConfig.remember(['后台新增']));
  assert.equal(await editor.$eval('#name-value', el => el.value), '秋日摄影', '外部更新不应打掉正在输入的名称');
  await editor.click('#save-name');
  await editor.waitForFunction(() => !document.querySelector('#library-list .entry-name'));
  await editor.locator('#name-search').fill('', {typingThreshold:0});
  await editor.waitForFunction(() => document.querySelectorAll('#library-list li').length === 4);
  await editor.type('#name-search', '待删除');
  page.once('dialog', dialog => dialog.dismiss()); await editor.click('[data-action=remove]');
  assert.deepEqual(await rows(), ['待删除']);
  page.once('dialog', dialog => dialog.accept()); await editor.click('[data-action=remove]');
  await editor.waitForFunction(() => !document.querySelector('#library-list .entry-name'));
  const exported = await settings.evaluate(async () => (await import('/workbench/resource-config.js')).resourceConfig.exportConfig());
  assert.deepEqual(exported.resourceNames, ['秋日摄影', '藏书', '后台新增']);
  await page.click('#tab-settings');
  await settings.waitForFunction(() => document.querySelector('#name-count').textContent.includes('3 个'));
  await page.click('#tab-batch'); await page.waitForSelector('#create-batch:enabled'); await page.click('#create-batch');
  await page.waitForSelector('#scan:enabled'); await page.click('#scan');
  await page.waitForSelector('.resource-card'); assert.equal(await page.$eval('.group-fields [name=name]', el => el.value), '秋日摄影');
  const batchId = new URL(page.url()).searchParams.get('batchId');
  await page.click('#tab-names'); await editor.locator('#name-search').fill('秋日摄影');
  page.once('dialog', dialog => dialog.accept()); await editor.click('[data-action=remove]');
  await editor.waitForFunction(() => !document.querySelector('#library-list .entry-name'));
  await page.reload(); await page.waitForSelector('#names-frame[src]'); await page.click('#tab-batch');
  await page.waitForSelector('.resource-card');
  assert.ok(batchId); assert.equal(new URL(page.url()).searchParams.get('batchId'), batchId);
  assert.equal(await page.$eval('.group-fields [name=name]', el => el.value), '秋日摄影', '移除库名不应重写已经扫描的组名');
});

test('名称多时搜索未展示项及标点，重复和取消编辑不改库', {timeout:30000}, async t => {
  const env = await launchFixture(t, {root:process.env.NETDISK_TEST_EXTENSION_DIR});
  await env.worker.evaluate(() => chrome.storage.local.set({resourceNames:[
    ...Array.from({length:300}, (_, i) => '样例' + i), '秋日#特辑', 'Cloud'
  ]}));
  const page = await env.browser.newPage(); await page.goto(env.origin + '/options/settings.html');
  await page.waitForSelector('#open-name-library'); await page.click('#open-name-library');
  await page.waitForSelector('#library-list .entry-name');
  assert.ok(await page.$$eval('#library-list li', rows => rows.length < 300));
  await page.click('#show-more');
  await page.locator('#name-search').fill('#');
  assert.deepEqual(await page.$$eval('.entry-name', rows => rows.map(row => row.textContent)), ['秋日#特辑']);
  await page.click('[data-action=rename]'); await page.locator('#name-value').fill('临时草稿'); await page.keyboard.press('Escape');
  assert.equal(await page.$eval('#name-value', el => el.value), '');
  await page.locator('#name-value').fill('Ｃｌｏｕｄ'); await page.click('#save-name');
  await page.waitForFunction(() => document.querySelector('#edit-status').textContent.includes('已存在'));
  const names = await env.worker.evaluate(async () => (await chrome.storage.local.get('resourceNames')).resourceNames);
  assert.equal(names.length, 302); assert.deepEqual(names.slice(-2), ['秋日#特辑', 'Cloud']);
});
