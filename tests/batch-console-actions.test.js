import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, addExtraction } from '../batch/model.js';
import * as groups from '../batch/resource-groups.js';
import { createStore } from '../batch/store.js';
import { createBatchRouter } from '../batch/router.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html' }; // 正式路由要求管理页身份。
function fixture(settings = {}) {
  let batch = createBatch({ windowId: 7, settings, tabs: [{ id: 1, url: 'https://forum.test/a' }, { id: 2, url: 'https://forum.test/b' }] });
  for (const page of batch.pages) batch = addExtraction(batch, page.id, { url: page.url, links: [{ url: 'https://pan.xunlei.com/s/shared' }] });
  return batch;
}
function router(store, browser = {}) {
  return createBatchRouter({ store, browser: { runtime: { id: 'abc' }, ...browser }, runner: { hasInflight: () => false, async tick() {} }, scanner: {} });
}

test('删除首个网页组保留其他来源的已保存任务、目录和回执', () => {
  assert.equal(typeof groups.removeGroup, 'function');
  const batch = fixture(), first = batch.groups[0], row = batch.resources[0];
  row.status = 'cloud_saved'; row.dirPath = '/实际目录'; row.chunks = [{ status: 'confirmed', receipt: { task: 'one' } }];
  const next = groups.removeGroup(batch, first.id, first.version);
  assert.equal(next.groups.length, 1); assert.equal(next.pages.length, 1); assert.equal(next.resources.length, 1);
  assert.equal(next.resources[0].sources.length, 1); assert.equal(next.resources[0].groupId, batch.groups[1].id);
  assert.equal(next.resources[0].dirPath, '/实际目录'); assert.deepEqual(next.resources[0].chunks, row.chunks);
  assert.equal(batch.groups.length, 2);
});

test('删组确认、版本及在途检查生效，最终删除仅清本组本地记录', async () => {
  const store = createStore(memoryBackend()), batch = fixture(), first = batch.groups[0];
  batch.resources[0].sources = [batch.resources[0].sources[0]]; batch.resources[0].status = 'local_saved';
  await store.putBatch(batch); await store.putLocalRecord({ batchId: batch.id, resourceId: batch.resources[0].id });
  await store.putLocalRecord({ batchId: 'another', resourceId: 'keep' }); await store.setHandle('other', { name: '已有文件' });
  const route = router(store), command = { type: 'batch.groupRemove', batchId: batch.id, groupId: first.id, version: first.version };
  await assert.rejects(route(command, sender), /确认/);
  await assert.rejects(route({ ...command, confirmDelete: true, version: first.version + 1 }, sender), /更新|版本/);
  await store.updateBatch(batch.id, (value) => { value.resources[0].fileWrites.mapping.status = 'writing'; return value; });
  await assert.rejects(route({ ...command, confirmDelete: true }, sender), /执行|写入/);
  await store.updateBatch(batch.id, (value) => { for (const entry of Object.values(value.resources[0].fileWrites)) entry.status = 'written'; return value; });
  assert.equal((await route({ ...command, confirmDelete: true }, sender)).ok, true);
  const saved = await store.getBatch(batch.id);
  assert.equal(saved.groups.length, 1); assert.equal(saved.pages.length, 1); assert.equal(saved.resources.length, 0);
  assert.equal((await store.listLocalRecords(batch.id)).length, 0);
  assert.equal((await store.listLocalRecords('another')).length, 1); assert.equal((await store.getHandle('other')).name, '已有文件');
});

for (const pending of [false, true]) test('打开原页复用其他窗口的休眠标签' + (pending ? '及待加载地址' : ''), async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  const activated = [], windows = [], created = []; // 仅替代浏览器边界，检索和优先级由正式路由执行。
  const route = router(store, { tabs: {
    async get() { throw new Error('原标签已关闭'); },
    async query() { return [{ id: 31, windowId: 9, discarded: true, url: pending ? '' : 'https://forum.test/a#reply', pendingUrl: pending ? 'https://forum.test/a' : undefined }]; },
    async update(id, options) { activated.push([id, options.active]); },
    async create(options) { created.push(options); return { id: 88, windowId: 10 }; },
    async sendMessage() { throw new Error('休眠页尚无脚本'); },
  }, windows: { async update(id, options) { windows.push([id, options.focused]); } } });
  await route({ type: 'batch.jump', batchId: batch.id, pageId: batch.pages[0].id, target: 'panel' }, sender);
  assert.deepEqual(activated, [[31, true]]); assert.deepEqual(windows, [[9, true]]); assert.equal(created.length, 0);
});

test('没有同地址标签才新建，不把不同查询参数当成原网页', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  const created = [];
  const route = router(store, { tabs: { async get() { throw new Error('关闭'); }, async query() { return [{ id: 2, url: 'https://forum.test/a?page=2' }]; },
    async create(value) { created.push(value.url); return { id: 3, windowId: 7 }; } }, windows: { async update() {} } });
  await route({ type: 'batch.jump', batchId: batch.id, pageId: batch.pages[0].id, target: 'source' }, sender);
  assert.deepEqual(created, ['https://forum.test/a']);
});

test('迅雷默认本地开关控制新项和未显式选项，不修改已保存资源', async () => {
  const cloud = fixture({ xunleiLocal: false });
  assert.equal(cloud.resources[0].mode, 'cloud'); assert.equal(cloud.resources[0].status, 'pending_validation');
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  assert.equal(batch.resources[0].mode, 'local');
  const route = router(store);
  await route({ type: 'batch.settings', batchId: batch.id, xunleiLocal: false }, sender);
  assert.equal((await store.getBatch(batch.id)).resources[0].mode, 'cloud');
  await route({ type: 'batch.settings', batchId: batch.id, xunleiLocal: true }, sender);
  assert.equal((await store.getBatch(batch.id)).resources[0].mode, 'local');
  await store.updateBatch(batch.id, (value) => { value.resources[0].modeExplicit = true; return value; });
  await route({ type: 'batch.settings', batchId: batch.id, xunleiLocal: false }, sender);
  assert.equal((await store.getBatch(batch.id)).resources[0].mode, 'local');
});

test('编辑响应返回持久化后的版本供自动保存使用', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  const result = await router(store)({ type: 'batch.groupEdit', batchId: batch.id, groupId: batch.groups[0].id, version: batch.groups[0].version, patch: { name: '新名称' } }, sender);
  assert.equal(result.batch?.groups[0].name, '新名称');
  assert.equal(result.batch.groups[0].version, batch.groups[0].version + 1);
});
