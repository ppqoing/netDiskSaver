import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, addExtraction } from '../batch/model.js';
import { createBatchRouter } from '../batch/router.js';
import { createStore } from '../batch/store.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 用真实批次模型和存储跑完整路由，浏览器替身只提供当前标签身份和域名设置。
async function fixture() {
  const url = 'https://example.test/post?q=one', store = createStore(memoryBackend());
  const tab = { id: 6, windowId: 7, url: url + '#正文' };
  const values = { settings: { panelDomains: ['example.test'] } };
  const browser = { runtime: { id: 'abc', getURL: path => 'chrome-extension://abc/' + path },
    storage: { local: { async get() { return { ...values }; }, async set(data) { Object.assign(values, data); } } },
    tabs: { async get() { return tab; }, async query() { return [tab]; }, async update() { return tab; }, async sendMessage() {} }, windows: { async update() {} } };
  const route = createBatchRouter({ browser, store, runner: { hasInflight: () => false }, scanner: {} });
  async function make(id, date, scanned = true) {
    let batch = createBatch({ id, createdAt: date, windowId: 7, tabs: [
      { id: 1, url, title: '同名' }, { id: 2, url: url.replace('one', 'two'), title: '同名' }] });
    if (scanned) batch = addExtraction(batch, batch.pages[0].id, { url, links: [{ url: 'https://pan.baidu.com/s/1Demo' }] });
    batch = addExtraction(batch, batch.pages[1].id, { url: batch.pages[1].url, archivePwd: '不可泄漏的码', links: [{ url: 'https://pan.quark.cn/s/other' }] });
    await store.putBatch(batch); return batch;
  }
  const top = { id: 'abc', frameId: 0, tab, url: tab.url };
  const frame = { ...top, frameId: 4, url: browser.runtime.getURL('workbench/page-review.html') };
  const manager = { id: 'abc', frameId: 0, url: browser.runtime.getURL('batch/manager.html') };
  return { url, tab, store, route, top, frame, manager, make, values };
}

test('手动打开取已扫描批次，工作台打开旧批次时精确对应；不返回其他帖子', async () => {
  const f = await fixture(), old = await f.make('old', '2026-11-01'), latest = await f.make('latest', '2026-11-02');
  await f.make('draft', '2026-11-03', false);
  assert.equal((await f.route({ type: 'pageReview.peek' }, f.top)).batchId, latest.id);
  await f.route({ type: 'batch.jump', target: 'source', batchId: old.id, pageId: old.pages[0].id }, f.manager);
  assert.equal((await f.route({ type: 'pageReview.peek' }, f.top)).batchId, old.id);
  const { batch } = await f.route({ type: 'pageReview.get', batchId: old.id }, f.frame);
  assert.equal(batch.groups.length, 1); assert.equal(batch.resources.length, 1);
  assert.equal(batch.resources[0].url, 'https://pan.baidu.com/s/1Demo');
  assert.doesNotMatch(JSON.stringify(batch), /不可泄漏的码|pan\.quark\.cn|q=two/);
  await f.store.deleteBatch(old.id);
  assert.equal((await f.route({ type: 'pageReview.get', batchId: old.id }, f.frame)).batch, null);
});

test('原页只显示自己的完整批次组号、核验进度和结论，不传任务凭据', async () => {
  const f = await fixture(), b = await f.make('progress', '2026-11-18');
  await f.store.updateBatch(b.id, batch => {
    batch.groups.reverse(); batch.mode = 'verifySaved'; batch.verificationRun = '核验秘密轮号';
    batch.resources[0].saveVerification = {runId:batch.verificationRun, status:'confirmed', message:'已核对任务', checkedAt:321};
    batch.resources[0].chunks = [{receipt:'私有回执'}]; return batch;
  });
  const {batch} = await f.route({type:'pageReview.get', batchId:b.id}, f.frame);
  assert.equal(batch.groupNumber, 2);
  assert.equal(batch.groupProgress.processed, 1);
  assert.deepEqual(batch.resources[0].saveVerification, {status:'confirmed', message:'已核对任务', checkedAt:321});
  assert.doesNotMatch(JSON.stringify(batch), /核验秘密轮号|私有回执|不可泄漏的码/);
});

test('本页结果返回本组的实际目录，不传共享链接所属组的私有目录', async () => {
  const f = await fixture(), b = await f.make('paths', '2026-11-16');
  const [own, other] = b.groups;
  await f.store.updateBatch(b.id, value => {
    value = addExtraction(value, b.pages[0].id, {url:f.url, links:[{url:'https://pan.quark.cn/s/other'}]});
    value.groups.find(group => group.id === own.id).dirPath = '/已校准/本帖';
    value.groups.find(group => group.id === other.id).dirPath = '/不公开/另一帖';
    value.resources.find(row => row.groupId === own.id).dirPath = '/过时缓存';
    return value;
  });
  const read = async () => (await f.route({type:'pageReview.get', batchId:b.id}, f.frame)).batch;
  const first = await read();
  assert.equal(first.resources.find(row => row.groupId === own.id).dirPath, '/已校准/本帖');
  assert.equal(first.resources.find(row => row.groupId === other.id).dirPath, '');
  assert.doesNotMatch(JSON.stringify(first), /不公开|过时缓存/);
  await f.store.updateBatch(b.id, value => {
    const row = value.resources.find(item => item.groupId === own.id);
    row.chunks = [{operationId:'内部提交凭据'}]; row.dirPath = '/提交时的目录'; return value;
  });
  const saved = await read();
  assert.equal(saved.resources.find(row => row.groupId === own.id).dirPath, '/提交时的目录');
  assert.doesNotMatch(JSON.stringify(saved), /内部提交凭据|不公开/);
});

test('原页改码、新增和移除只写对应批次；冲突、运行中以及跨页写入被拒绝', async () => {
  const f = await fixture(), b = await f.make('batch', '2026-11-02'), group = b.groups[0], row = b.resources[0];
  const change = (action, rest) => f.route({ type: 'pageReview.change', action, batchId: b.id, groupId: group.id, ...rest }, f.frame);
  await change('edit', { resourceId: row.id, version: row.version, patch: { pwd: 'good' } });
  const saved = await f.store.getBatch(b.id); assert.equal(saved.resources[0].pwd, 'good');
  await assert.rejects(change('edit', {resourceId: row.id, version: row.version, patch: {pwd:'lost'}}));
  await assert.rejects(change('edit', {resourceId:b.resources[1].id, version:b.resources[1].version, patch:{pwd:'no'}}));
  await change('groupEdit', {version: group.version, patch: {dirPath:'/已校准', archivePwd:'zip'}});
  const added = (await change('add', {version: group.version + 1, patch:{url:'https://mypikpak.com/s/manual', mode:'local'}})).batch;
  assert.equal(added.resources.at(-1).dirPath, '/已校准');
  await change('remove', {resourceId:added.resources.at(-1).id, version:added.resources.at(-1).version});
  assert.equal((await f.store.getBatch(b.id)).resources.length, 2);
  await f.store.updateBatch(b.id, value => { value.status='running'; return value; });
  await assert.rejects(change('groupEdit', {version:added.groups[0].version+1, patch:{name:'不改'}}), /暂停|在途/);
});

test('只有已配置域名的当前原网页和对应扩展编辑器能访问，无结果不误开', async () => {
  const f = await fixture(), b = await f.make('batch', '2026-11-02', false);
  assert.equal((await f.route({type:'pageReview.peek'}, f.top)).batchId, null);
  const msg = {type:'pageReview.get', batchId:b.id};
  await assert.rejects(f.route(msg, f.top));
  await assert.rejects(f.route(msg, {...f.frame, url:'https://example.test/an-iframe'}));
  f.tab.pendingUrl = 'https://other.test/';
  await assert.rejects(f.route(msg, f.frame));
  delete f.tab.pendingUrl; f.values.settings.panelDomains = [];
  await assert.rejects(f.route(msg, f.frame));
});

test('原页的空组也可读取购买警告；不返回其他帖子的结果和内部购买令牌', async () => {
  const f = await fixture(), b = await f.make('warning', '2026-11-16', false);
  await f.store.updateBatch(b.id, value => {
    Object.assign(value.pages[0], {status:'needs_attention', purchaseRequired:true,
      purchase:{state:'unknown', message:'请核对购买记录', token:'内部购买令牌'}});
    value.pages[1].purchase = {state:'failed', message:'另一帖子的购买回执'};
    return value;
  });
  const {batch} = await f.route({type:'pageReview.get',batchId:b.id},f.frame);
  assert.equal(batch.pages?.length, 1);
  assert.deepEqual(batch.groups[0].pageIds, [batch.pages[0].id]);
  assert.equal(batch.pages[0].purchase.state, 'unknown');
  assert.equal(batch.pages[0].purchase.message, '请核对购买记录');
  assert.doesNotMatch(JSON.stringify(batch), /另一帖子的购买回执|内部购买令牌/);
});

test('待购买和空结果仍可校准；已提交及多网页共用的链接不能在一个原页里改写', async () => {
  const f = await fixture(), b = await f.make('test', '2026-11-03', false), page = b.pages[0], group = b.groups[0];
  const read = () => f.route({type:'pageReview.get',batchId:b.id}, f.frame);
  await f.store.updateBatch(b.id, value => addExtraction(value, page.id, {url:f.url, purchaseRequired:true, links:[]}));
  const pay = (await read()).batch; assert.equal(pay.page.purchaseRequired,true); assert.equal(pay.resources.length,0);
  const manual = await f.route({type:'pageReview.change', action:'add', batchId:b.id, groupId:group.id, version:pay.groups[0].version,
    patch:{url:'https://mypikpak.com/s/own', mode:'local'}}, f.frame);
  assert.equal(manual.batch.page.purchaseRequired,true, '补链不购买，也不伪造解锁成功');
  await f.store.updateBatch(b.id, value => {
    value = addExtraction(value, page.id, {url:f.url, links:[{url:'https://pan.quark.cn/s/other'}]});
    const done = value.resources.find(row => row.platform === 'pikpak'); done.status='cloud_saved';
    done.chunks=[{receipt:'不应传出的回执'}]; done.fileWrites={mapping:{status:'written',line:'不应传出的原文'}};
    return value;
  });
  const view = (await read()).batch;
  assert.doesNotMatch(JSON.stringify(view), /不应传出|不可泄漏的码/);
  for (const row of view.resources) await assert.rejects(f.route({type:'pageReview.change',action:'edit',batchId:b.id,
    groupId:group.id,resourceId:row.id,version:row.version,patch:{url:'https://mypikpak.com/s/replaced'}},f.frame));
  assert.equal((await f.store.getBatch(b.id)).resources.length,2);
});
