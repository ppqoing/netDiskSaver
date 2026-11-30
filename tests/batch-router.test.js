import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../batch/store.js';
import { createBatch, addExtraction } from '../batch/model.js';
import { memoryBackend } from './helpers/batch-fixtures.js';
import { createBatchRunner } from '../batch/runner.js';
const mod = await import('../batch/router.js').catch(() => ({}));
test('点原网页后，即使后台重启且跨窗口有多个同址页，单页重扫仍读取实际打开的普通标签', async () => {
  const url = 'https://forum.test/post?id=31', store = createStore(memoryBackend());
  const batch = createBatch({ windowId: 1, tabs: [{ id: 12, url }] }), pageId = batch.pages[0].id;
  await store.putBatch(batch);
  const records = {}, opened = [], scanned = [];
  const session = { async get(key) { return { [key]: records[key] }; }, async set(entries) { Object.assign(records, entries); } };
  let tabs = [{ id: 82, windowId: 9, url, incognito: true }, { id: 72, windowId: 7, url: url + '#post' }];
  const browser = { runtime: { id: 'abc' }, storage: { session }, windows: { async update() {} }, tabs: {
    async query() { return tabs; }, async update(id) { opened.push(id); },
  } };
  const scanner = { async scanTab(live, {token}) {
    scanned.push(live.tabId);
    return { status: 'done', token, tabId: live.tabId, extraction: { url: live.url, links: [] } };
  } };
  const makeRoute = () => mod.createBatchRouter({ browser, store, scanner, runner: createBatchRunner({ store, scanner, providers: {} }) });
  const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html', tab: { windowId: 3, incognito: false } };
  await makeRoute()({ type: 'batch.jump', target: 'source', batchId: batch.id, pageId }, sender);
  assert.deepEqual(opened, [72], '非隐私工作台不得切入同址隐私窗口');
  tabs = [{id: 99, windowId: 8, url}, ...tabs];
  const {batch: saved} = await makeRoute()({ type: 'batch.scanPageNow', batchId: batch.id, pageId }, sender);
  assert.deepEqual(scanned, [72]); assert.equal(saved.pages[0].status, 'done');
  assert.equal(saved.sourceWindowId, 1); assert.equal(saved.pages[0].windowId, 1);
  assert.equal(saved.pages[0].url, url);
});
test('工作台单页重扫只交给指定页的只读任务，返回该批次统计；网页无权触发', async () => {
  const store = createStore(memoryBackend());
  const batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://forum.test/a' }, { id: 2, url: 'https://forum.test/b' }] });
  const target = batch.pages[1], request = { type: 'batch.scanPageNow', batchId: batch.id, pageId: target.id };
  await store.putBatch(batch);
  const route = mod.createBatchRouter({ browser: { runtime: { id: 'abc' } }, store, scanner: {}, runner: {
    scanPageNow: (id, pageId) => store.updateBatch(id, current => addExtraction(current, pageId, { url: target.url, links: [] })),
  } });
  await assert.rejects(route(request, { id: 'abc', url: target.url, tab: { id: 2 } }), /权限/);
  const result = await route(request, { id: 'abc', url: 'chrome-extension://abc/batch/manager.html' });
  assert.deepEqual(result.batch.pages.map(page => page.status), ['queued', 'done']);
  assert.equal(result.summary.pages.done, 1);
});
test('控制命令拒绝内容页与伪造域名，打开仅采用真实来源窗口', async () => {
  assert.equal(typeof mod.createBatchRouter, 'function');
  const windows = []; const browser = { runtime: { id: 'abc', getURL: (p) => 'chrome-extension://abc/' + p }, tabs: { async query() { return []; }, async create(value) { windows.push(value); return { id: 19 }; } } };
  const route = mod.createBatchRouter({ browser, store: createStore(memoryBackend()), runner: {}, scanner: {} });
  for (const url of ['https://page.test', 'chrome-extension://abc.evil/batch/manager.html', 'chrome-extension://abc/options/options.html']) {
    await assert.rejects(route({ type: 'batch.command', command: 'start' }, { id: 'abc', url }), /权限/);
  }
  await route({ type: 'batch.open', windowId: 99 }, { id: 'abc', url: 'https://page.test', tab: { windowId: 7 } });
  assert.match(windows[0].url, /windowId=7/);
});
test('文件租约只给一个宿主，删除不能越过在途写入', async () => {
  assert.equal(typeof mod.createBatchRouter, 'function');
  const store = createStore(memoryBackend()); const batch = createBatch({ windowId: 7, tabs: [] }); await store.putBatch(batch);
  const route = mod.createBatchRouter({ browser: { runtime: { id: 'abc' } }, store, runner: { hasInflight: () => true }, scanner: {} });
  const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html', tab: { id: 10 } };
  const lease = await route({ type: 'batch.fileLease', batchId: batch.id, owner: 'one' }, sender);
  assert.equal(lease.ok, true);
  await assert.rejects(route({ type: 'batch.fileLease', batchId: batch.id, owner: 'two' }, { ...sender, tab: { id: 11 } }), /写入/);
  await assert.rejects(route({ type: 'batch.delete', batchId: batch.id, confirmDelete: true }, sender), /在途/);
  await assert.rejects(route({ type: 'batch.fileAck', batchId: batch.id, owner: 'one', token: 'wrong' }, sender), /租约/);
});

test('购买检查点只接受绑定标签与一次性身份，重复确认和跨页结果被拒绝', async () => {
  const store = createStore(memoryBackend());
  const batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://forum.test/thread-123-1-1.html' }] });
  batch.mode = 'purchase'; batch.status = 'running';
  batch.pages[0].purchase = { token: 'one-operation', state: 'preparing' };
  await store.putBatch(batch);
  const browser = { runtime: { id: 'abc' }, tabs: { async get() { return { id: 1, windowId: 7, url: batch.pages[0].url }; } } };
  const route = mod.createBatchRouter({ browser, store, runner: {}, scanner: {} });
  const sender = { id: 'abc', url: batch.pages[0].url, frameId: 0, tab: { id: 1, windowId: 7 } };
  const message = { type: 'batch.purchaseCheckpoint', batchId: batch.id, pageId: batch.pages[0].id, token: 'one-operation' };
  for (const invalid of [{ ...sender, tab: { id: 2, windowId: 7 } }, { ...sender, frameId: 1 }, { ...sender, url: 'https://evil.test/' }]) {
    await assert.rejects(route(message, invalid), /购买|身份|来源/);
  }
  assert.equal((await route(message, sender)).ok, true);
  assert.equal((await store.getBatch(batch.id)).pages[0].purchase.state, 'submitted');
  await assert.rejects(route(message, sender), /重复|确认|提交/);
  await assert.rejects(route({ ...message, type: 'batch.purchaseResult', state: 'done' }, { ...sender, url: 'https://forum.test/thread-456-1-1.html' }), /购买|来源/);
  await route({ ...message, type: 'batch.purchaseResult', state: 'done' }, sender);
  assert.equal((await store.getBatch(batch.id)).pages[0].purchase.state, 'done');
});

test('页面在购买期限后才来领取确认：即使后台尚未处理超时也不可确认扣费', async () => {
  const store = createStore(memoryBackend());
  const batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://forum.test/late' }] });
  const page = batch.pages[0]; // 模拟休眠唤醒时，后台超时计时器还没得到执行。
  batch.mode = 'purchase'; batch.status = 'running'; page.status = 'purchasing';
  page.purchase = { state: 'preparing', token: 'late', deadlineAt: Date.now() - 1 };
  await store.putBatch(batch);
  const tab = { id: 1, windowId: 7, url: page.url };
  const route = mod.createBatchRouter({ store, browser: { runtime: { id: 'abc' }, tabs: { async get() { return tab; } } }, runner: {}, scanner: {} });
  const sender = { id: 'abc', frameId: 0, tab, url: page.url };
  await assert.rejects(route({ type: 'batch.purchaseCheckpoint', batchId: batch.id, pageId: page.id, token: 'late' }, sender), /超时|过期|时限/);
  assert.equal((await store.getBatch(batch.id)).pages[0].purchase.submittedAt, undefined);
});

// 解锁和正文必须一次落盘；窗口关闭或下一次握手失败时仍保留该组的链接。
test('已授权原帖携带下载框回报时同时入组，不采信错帖或仍锁定的正文', async () => {
  const store = createStore(memoryBackend()), url = 'https://forum.test/thread-46-1-1.html';
  const batch = createBatch({windowId:7,tabs:[{id:46,url}]}), page = batch.pages[0];
  Object.assign(page, {status:'purchasing',purchase:{state:'submitted',token:'receipt',submittedAt:'已授权',requiresBox:true}});
  await store.putBatch(batch);
  const tab = {id:46,windowId:7,url}, sender = {id:'abc',frameId:0,tab,url};
  const route = mod.createBatchRouter({store,browser:{runtime:{id:'abc'},tabs:{get:async()=>tab}},runner:{},scanner:{}});
  const message = {type:'batch.purchaseResult',state:'done',batchId:batch.id,pageId:page.id,token:'receipt'};
  const extraction = {url,purchaseRequired:false,purchaseBox:'unlocked',links:[{url:'https://pan.baidu.com/s/1sample46',pwd:'ab12'}],magnets:[]};
  for (const patch of [{url:url+'#另一个地址'},{purchaseBox:'locked'},{purchaseRequired:true}]) {
    await assert.rejects(route({...message,extraction:{...extraction,...patch}},sender), /正文|原帖|解锁/);
  }
  assert.equal((await store.getBatch(batch.id)).pages[0].purchase.state,'submitted');
  await route({...message,extraction},sender);
  const saved = await store.getBatch(batch.id);
  assert.equal(saved.pages[0].status,'done'); assert.ok(saved.pages[0].purchase.extractedAt);
  assert.deepEqual(saved.resources.map(row=>[row.sources[0].pageId,row.pwd]), [[page.id,'ab12']]);
});

test('资源映射允许云端已确认结果，不允许把未确认转存写成成功记录', async () => {
  const store = createStore(memoryBackend()); const batch = createBatch({ windowId: 7, tabs: [] });
  batch.resources = [{ id: 'done', status: 'cloud_saved', fileStatus: 'none' }, { id: 'pending', status: 'pending_confirmation', fileStatus: 'none' }];
  await store.putBatch(batch);
  const route = mod.createBatchRouter({ browser: { runtime: { id: 'abc' } }, store, runner: {}, scanner: {} });
  const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html', tab: { id: 10 } };
  const { lease } = await route({ type: 'batch.fileLease', batchId: batch.id, owner: 'writer' }, sender);
  const request = { type: 'batch.fileAck', batchId: batch.id, owner: 'writer', token: lease.token, resourceId: 'done', kind: 'mapping', state: 'writing' };
  await route(request, sender); await route({ ...request, state: 'written' }, sender);
  assert.equal((await store.getBatch(batch.id)).resources[0].fileStatus, 'written');
  await assert.rejects(route({ ...request, resourceId: 'pending' }, sender), /确认|完成/);
});

test('网页共用编辑和链接增删需要管理页身份，运行中不可改清单', async () => {
  const store = createStore(memoryBackend());
  let batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://forum.test/one', title: '一组' }] });
  batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1One' }] });
  await store.putBatch(batch);
  const route = mod.createBatchRouter({ browser: { runtime: { id: 'abc' } }, store, runner: { hasInflight: () => false }, scanner: {} });
  const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html' };
  const groupId = batch.groups[0].id;
  const change = { type: 'batch.groupEdit', batchId: batch.id, groupId, version: batch.groups[0].version, patch: { name: '统一' } };
  await assert.rejects(route(change, { id: 'abc', url: 'https://forum.test/one' }), /权限/);
  assert.equal((await route(change, sender)).ok, true);
  batch = await store.getBatch(batch.id);
  assert.equal(batch.resources[0].name, '统一');
  await route({ type: 'batch.resourceAdd', batchId: batch.id, groupId, version: batch.groups[0].version, patch: { url: 'https://pan.quark.cn/s/other' } }, sender);
  batch = await store.getBatch(batch.id);
  await route({ type: 'batch.resourceRemove', batchId: batch.id, groupId, resourceId: batch.resources[1].id, version: batch.resources[1].version }, sender);
  assert.equal((await store.getBatch(batch.id)).resources.length, 1);
  await store.updateBatch(batch.id, (value) => { value.status = 'running'; return value; });
  await assert.rejects(route({ ...change, version: (await store.getBatch(batch.id)).groups[0].version }, sender), /暂停|在途/);
});

test('批次删除必须明确确认，仅清所选批次且不碰其他记录和文件句柄', async () => {
  const store = createStore(memoryBackend());
  for (const id of ['one', 'two']) {
    await store.putBatch(createBatch({ id, windowId: 7, tabs: [] }));
    await store.putLocalRecord({ batchId: id, resourceId: 'r' });
  }
  await store.setHandle('mapping', { name: '原文件.txt' });
  const route = mod.createBatchRouter({ browser: { runtime: { id: 'abc' } }, store, runner: { hasInflight: () => false }, scanner: {} });
  const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html' };
  await assert.rejects(route({ type: 'batch.delete', batchId: 'one' }, sender), /确认/);
  assert.equal((await route({ type: 'batch.delete', batchId: 'one', confirmDelete: true }, sender)).ok, true);
  assert.equal(await store.getBatch('one'), undefined);
  assert.equal((await store.listLocalRecords('one')).length, 0);
  assert.equal((await store.listLocalRecords('two')).length, 1);
  assert.equal((await store.getHandle('mapping')).name, '原文件.txt');
});
