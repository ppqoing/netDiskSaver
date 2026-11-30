import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';

// 本机双页走真实“仅扫描”，通过用户键盘校准；不登录网盘，不访问真实资源。
for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + ' 原网页显示本页结果、修改自动回到工作台，刷新仍可校准', { timeout: 55000 }, async t => {
  const env = await launchFixture(t, { edge, root:process.env.PAGE_REVIEW_EXTENSION_DIR && resolve(process.env.PAGE_REVIEW_EXTENSION_DIR), panelDomains:['127.0.0.1'], handleRequest(req, res) {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end('<title>相同标题</title><article>' + (req.url === '/a' ? 'https://pan.baidu.com/s/1OnlyA' : 'https://pan.quark.cn/s/onlyB') + '</article>');
  } });
  const {worker, browser, baseUrl, origin} = env;
  const source = await browser.newPage(); await source.goto(baseUrl+'/a'); await source.waitForSelector('#netdisk-saver-host');
  const other = await browser.newPage(); await other.goto(baseUrl+'/b');
  const windowId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].windowId, source.url());
  const manager = await browser.newPage(); await manager.goto(origin+'/batch/manager.html?windowId='+windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#scan').disabled); await manager.click('#scan');
  await manager.waitForFunction(() => document.querySelector('#scope').textContent.includes('本轮处理结束'));
  // 先从工作台跳回原页；使用浏览器实际可见性而非直接给面板填入测试数据。
  const group = await manager.$eval('.resource-group .source-url', (_, url) => [...document.querySelectorAll('.resource-group')].find(el=>el.querySelector('.source-url').textContent===url).dataset.groupId, source.url());
  await manager.locator('.resource-group[data-group-id="'+group+'"] .open-source').click();
  async function editor(page) {
    await page.waitForSelector('pierce/#ns-review-frame', { visible:true, timeout:6000 });
    const el = await page.$('pierce/#ns-review-frame'), frame = await el.contentFrame();
    await frame.waitForSelector('.resource-card input[name=url]'); return frame;
  }
  const frame = await editor(source);
  assert.deepEqual(await frame.$$eval('.resource-card input[name=url]', nodes=>nodes.map(el=>el.value)), ['https://pan.baidu.com/s/1OnlyA']);
  await frame.type('.resource-card input[name=pwd]', 'abc7');
  await frame.waitForFunction(() => document.querySelector('#notice').textContent.includes('已同步'), {timeout:6000})
    .catch(async error => { throw new Error(error.message + '；原页状态：' + await frame.$eval('#notice', el => el.textContent)); });
  const stored = await manager.evaluate(async () => (await chrome.runtime.sendMessage({type:'batch.get',batchId:new URL(location.href).searchParams.get('batchId')})).batch.resources);
  assert.equal(stored.find(row => row.groupId === group).pwd, 'abc7', '已确认的原网页修改应持久写回本批次');
  await manager.bringToFront();
  await manager.waitForFunction(id => document.querySelector('.resource-group[data-group-id="'+id+'"] .resource-card input[name=pwd]')?.value==='abc7', {timeout:6000}, group);
  await other.bringToFront();
  const second = await editor(other);
  assert.deepEqual(await second.$$eval('.resource-card input[name=url]', nodes=>nodes.map(el=>el.value)), ['https://pan.quark.cn/s/onlyB']);
  await second.locator('.new-link').click();
  // 新增表单须先异步提交旧草稿；等输入框出现后再填写，不依赖一次点击的渲染时序。
  await second.locator('.add-link-form input[name=url]').fill('https://mypikpak.com/s/added');
  await second.locator('.add-link').click();
  await second.waitForFunction(() => document.querySelectorAll('.resource-card').length === 2);
  await second.locator('.resource-card:last-child .remove-row').click(); // 后台同步通知可能刚刚替换按钮节点。
  await second.waitForFunction(() => document.querySelectorAll('.resource-card').length === 1);
  await source.bringToFront(); await source.reload();
  assert.equal(await (await editor(source)).$eval('.resource-card input[name=pwd]', el=>el.value), 'abc7');
});

// 两页真实扫描共用链接：根据持久所有权选择非所属组，避免依赖扫描并发完成顺序。
for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + ' 非所属原帖展示共享链接且校准独占链接、焦点目录更新与刷新不崩溃', { timeout:55000 }, async t => {
  const sharedUrl = 'https://pan.baidu.com/s/1SharedReview'; // 两个原帖共同引用的真实提取输入。
  const env = await launchFixture(t, { edge, root:process.env.PAGE_REVIEW_EXTENSION_DIR && resolve(process.env.PAGE_REVIEW_EXTENSION_DIR), panelDomains:['127.0.0.1'], handleRequest(req, res) {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end('<title>共享校准' + req.url + '</title><article>' + sharedUrl + '\nhttps://pan.quark.cn/s/unique' + (req.url === '/a' ? 'A' : 'B') + '</article>');
  } });
  const {browser, worker, baseUrl, origin} = env; // 隔离浏览器与本机服务由夹具统一关闭。
  const first = await browser.newPage(); await first.goto(baseUrl+'/a');
  const second = await browser.newPage(); await second.goto(baseUrl+'/b');
  const windowId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].windowId, first.url());
  const manager = await browser.newPage(); await manager.goto(origin+'/batch/manager.html?windowId='+windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled); await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#scan').disabled); await manager.click('#scan');
  await manager.waitForFunction(() => document.querySelector('#scope').textContent.includes('本轮处理结束'));
  // 仅从真实批次读取所有权，不注入编辑器快照或伪造资源。
  const batch = await manager.evaluate(async () => (await chrome.runtime.sendMessage({type:'batch.get', batchId:new URL(location.href).searchParams.get('batchId')})).batch);
  const shared = batch.resources.find(row => row.url === sharedUrl);
  assert.ok(shared); assert.equal(shared.sources.length, 2);
  const guest = batch.groups.find(group => group.id !== shared.groupId);
  const owner = batch.groups.find(group => group.id === shared.groupId);
  const own = batch.resources.find(row => row.groupId === guest.id);
  assert.ok(own, '非所属组必须同时含有自己的独占链接');
  const page = [first,second].find(item => item.url() === guest.url);
  await manager.locator('.resource-group[data-group-id="'+guest.id+'"] .open-source').click();
  await page.waitForSelector('pierce/#ns-review-frame', {visible:true, timeout:6000});
  let frame = await (await page.$('pierce/#ns-review-frame')).contentFrame(); // 真实原网页内的扩展编辑器。
  await frame.waitForFunction(() => document.querySelectorAll('.resource-card').length === 2 || document.querySelector('#notice').textContent.includes('rootPath'), {timeout:6000});
  assert.equal(await frame.$eval('#notice', el => el.textContent.includes('rootPath')), false, '初次渲染不得因精简快照缺少 settings/所属组而崩溃');
  const sharedCard = '.resource-card[data-resource-id="'+shared.id+'"]', ownCard = '.resource-card[data-resource-id="'+own.id+'"]';
  assert.deepEqual((await frame.$$eval('.resource-card input[name=url]', nodes => nodes.map(el => el.value))).sort(), [sharedUrl,own.url].sort());
  assert.equal(await frame.$eval(sharedCard, (el, directory) => !el.querySelector('.destination-path') && !el.textContent.includes(directory), owner.dirPath), true, '共享链接不得泄露其他组目录');
  assert.equal(await frame.$eval(sharedCard, el => [...el.querySelectorAll('input,select')].every(input => input.disabled)), true, '共享链接参数必须只读');
  await frame.type(ownCard+' input[name=pwd]', 'test7');
  await frame.waitForFunction(() => document.querySelector('#notice').textContent.includes('已同步'), {timeout:6000});
  // 保持目录输入框焦点，触发自动保存后的 updatePaths 分支。
  await frame.locator('.group-fields input[name=name]').fill('原页独占目录');
  await frame.waitForFunction(selector => document.querySelector(selector+' .destination-path')?.textContent.includes('/原页独占目录'), {timeout:6000}, ownCard);
  assert.equal(await frame.evaluate(() => document.activeElement.name), 'name');
  assert.equal(await frame.$eval('#notice', el => el.textContent.includes('rootPath')), false);
  const saved = await manager.evaluate(async () => (await chrome.runtime.sendMessage({type:'batch.get', batchId:new URL(location.href).searchParams.get('batchId')})).batch);
  assert.equal(saved.resources.find(row => row.id === own.id).pwd, 'test7');
  assert.match(saved.groups.find(group => group.id === guest.id).dirPath,/^\/网盘快存\/\d{4}-\d\d-\d\d\/原页独占目录$/);
  assert.equal(saved.groups.find(group => group.id === owner.id).dirPath, owner.dirPath);
  await page.reload(); await page.waitForSelector('pierce/#ns-review-frame', {visible:true, timeout:6000});
  frame = await (await page.$('pierce/#ns-review-frame')).contentFrame();
  await frame.waitForSelector(ownCard+' input[name=pwd]');
  assert.equal(await frame.$eval(ownCard+' input[name=pwd]', el => el.value), 'test7');
  assert.equal(await frame.$eval('.group-fields input[name=name]', el => el.value), '原页独占目录');
  assert.equal(await frame.$$eval('.resource-card', nodes => nodes.length), 2);
});
