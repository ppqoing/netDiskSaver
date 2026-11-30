import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, addExtraction, editGroup } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRouter } from '../batch/router.js';
import { memoryBackend } from './helpers/batch-fixtures.js';
const module = await import('../batch/autosave.js').catch(() => ({})); // 缺失接口由明确行为断言报告。

async function setup(t, intercept) {
  assert.equal(typeof module.createAutosave, 'function');
  const store = createStore(memoryBackend());
  let current = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://forum.test/a', title: '原名称' }] });
  current = addExtraction(current, current.pages[0].id, { url: current.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test' }] });
  await store.putBatch(current);
  const route = createBatchRouter({ store, browser: { runtime: { id: 'test' } }, runner: { hasInflight: () => false, async tick() {} }, scanner: {} });
  const drafts = new Map(), saved = []; // 使用正式模型/路由/存储，只替代扩展消息传输。
  const auto = module.createAutosave({ drafts, getBatch: () => current, delay: 10,
    async sendCommand(command) { const result = await route(command, { id: 'test', url: 'chrome-extension://test/batch/manager.html' }); if (intercept) await intercept(command); return result; },
    onSaved(batch) { current = batch; saved.push(batch.id); }, onState() {}, onError() {},
  });
  t.after(() => auto.dispose());
  return { store, drafts, auto, batch: current, saved, switchBatch: (batch) => { current = batch; auto.reset(); } };
}

test('组和链接连续修改自动合并最新版本，不需要手动保存', async (t) => {
  const { auto, store, batch, drafts } = await setup(t);
  auto.edit('group:' + batch.groups[0].id, 'name', '新的共用名称');
  auto.edit(batch.resources[0].id, 'pwd', '2468');
  await auto.flush();
  const saved = await store.getBatch(batch.id);
  assert.equal(saved.groups[0].name, '新的共用名称'); assert.equal(saved.resources[0].pwd, '2468'); assert.equal(drafts.size, 0);
});

test('只停止输入也会自动持久化，空新增框不阻塞', async (t) => {
  const { auto, store, batch, drafts } = await setup(t);
  drafts.set('add:' + batch.groups[0].id, { patch: {} });
  auto.edit('group:' + batch.groups[0].id, 'name', '停止输入后保存');
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await store.getBatch(batch.id)).groups[0].name === '停止输入后保存') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await store.getBatch(batch.id)).groups[0].name, '停止输入后保存');
  await auto.flush();
});

test('同字段并发冲突保留输入，不同字段并发可以安全合并', async (t) => {
  const { auto, store, batch, drafts } = await setup(t), key = 'group:' + batch.groups[0].id;
  auto.edit(key, 'name', '本页修改');
  await store.updateBatch(batch.id, (value) => editGroup(value, value.groups[0].id, { archivePwd: '其他页备注' }, value.groups[0].version));
  await auto.flush();
  assert.equal((await store.getBatch(batch.id)).groups[0].archivePwd, '其他页备注');
  auto.edit(key, 'name', '不能覆盖远端');
  await store.updateBatch(batch.id, (value) => editGroup(value, value.groups[0].id, { name: '另一页名称' }, value.groups[0].version));
  await assert.rejects(auto.flush(), /冲突|其他控制台|已.*修改/);
  assert.equal((await store.getBatch(batch.id)).groups[0].name, '另一页名称'); assert.equal(drafts.get(key).patch.name, '不能覆盖远端');
});

test('保存响应未返回时继续输入，最后的值不会被旧响应清掉', async (t) => {
  let release, entered; const gate = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { entered = resolve; });
  let first = true;
  const { auto, store, batch } = await setup(t, async (command) => { if (command.type === 'batch.groupEdit' && first) { first = false; entered(); await gate; } });
  const key = 'group:' + batch.groups[0].id;
  auto.edit(key, 'name', '第一版'); const work = auto.flush(); await started;
  auto.edit(key, 'name', '最后一版'); release(); await work;
  assert.equal((await store.getBatch(batch.id)).groups[0].name, '最后一版');
});

test('保存途中连续修改后改回原值，也必须覆盖已经发出的请求', async (t) => {
  let release, entered; const gate = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { entered = resolve; });
  let first = true;
  const { auto, store, batch } = await setup(t, async (command) => { if (command.type === 'batch.groupEdit' && first) { first = false; entered(); await gate; } });
  const key = 'group:' + batch.groups[0].id;
  auto.edit(key, 'name', '已发送的值'); const work = auto.flush(); await started;
  auto.edit(key, 'name', '中间输入'); auto.edit(key, 'name', '原名称'); release(); await work;
  assert.equal((await store.getBatch(batch.id)).groups[0].name, '原名称');
});

test('空链接给出具体错误并保留草稿，不会用旧链接继续', async (t) => {
  const { auto, batch, drafts, store } = await setup(t);
  auto.edit(batch.resources[0].id, 'url', '');
  await assert.rejects(auto.flush(), /请填写链接/);
  assert.equal(drafts.get(batch.resources[0].id).patch.url, '');
  assert.equal((await store.getBatch(batch.id)).resources[0].url, 'https://pan.baidu.com/s/1Test');
});

test('切换批次后旧保存响应不能覆盖当前视图或提交到新批次', async (t) => {
  let release, entered; const gate = new Promise((resolve) => { release = resolve; }), started = new Promise((resolve) => { entered = resolve; });
  const { auto, store, batch, saved, switchBatch } = await setup(t, async (command) => { if (command.type === 'batch.groupEdit') { entered(); await gate; } });
  auto.edit('group:' + batch.groups[0].id, 'name', '旧批次修改'); const work = auto.flush(); await started;
  const other = createBatch({ windowId: 8, tabs: [] }); await store.putBatch(other); switchBatch(other); release(); await work;
  assert.deepEqual(saved, []); assert.equal((await store.getBatch(other.id)).resources.length, 0);
});

for (const sameField of [false, true]) test('规则读取后另一控制台插入修改：' + (sameField ? '同字段冲突不能覆盖' : '其他字段必须保留'), async (t) => {
  let store, first = true;
  const env = await setup(t, async (command) => {
    if (command.type === 'batch.get' && first) {
      first = false;
      await store.updateBatch(command.batchId, (batch) => { if (sameField) batch.settings.concurrency = 4; else batch.settings.xunleiLocal = false; return batch; });
    }
  });
  store = env.store; env.auto.edit('settings', 'concurrency', 3);
  if (sameField) await assert.rejects(env.auto.flush(), /冲突|其他控制台|已.*修改/);
  else await env.auto.flush();
  const saved = await store.getBatch(env.batch.id);
  assert.equal(saved.settings.concurrency, sameField ? 4 : 3);
  assert.equal(saved.settings.xunleiLocal, sameField ? true : false);
  if (sameField) assert.equal(env.drafts.get('settings').patch.concurrency, 3);
});
