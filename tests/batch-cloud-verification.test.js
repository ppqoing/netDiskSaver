import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../batch/store.js';
import { createBatch, addExtraction } from '../batch/model.js';
import { createBatchRunner } from '../batch/runner.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 组装一个已提取的批次，测试只读核验不会触发网页扫描或新的保存请求。
function fixture() {
  const store = createStore(memoryBackend());
  const batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://fixture.test/page' }] });
  const next = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [
    { url: 'https://pan.baidu.com/s/1verify' }, { url: 'https://pan.quark.cn/s/no-receipt' }, { url: 'https://pan.quark.cn/s/ready-only' },
  ] });
  return { store, batch: next };
}

async function until(check) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 2)); }
  throw new Error('核验队列未完成');
}

test('一键核对目标路径，无回执也查，找到实际文件后才晋级云端已保存', async () => {
  const { store, batch } = fixture();
  batch.settings.delaySeconds = 0;
  batch.mode = 'auto'; batch.status = 'waiting';
  const [saved, localOnly, notSubmitted] = batch.resources;
  Object.assign(saved, { status: 'pending_confirmation', expectedEntries:[{id:'1',name:'file',kind:'file',bytes:'9'}], chunks: [{ id: 'c', entryIds:['1'], status:'pending' }] });
  Object.assign(localOnly, { mode: 'local', status: 'local_saved', chunks: [] });
  Object.assign(notSubmitted, { mode: 'cloud', status: 'ready', chunks: [] });
  await store.putBatch(batch);
  let queried = 0, writes = 0;
  const runner = createBatchRunner({ store, scanner: { async scanTab() { throw new Error('校验不应扫描网页'); } }, providers: {
    baidu: { async listSavedDirectory() { queried++; return [{id:'dest',name:'file',kind:'file',bytes:'9'}]; }, async saveChunk() { writes++; } },
    quark: { async listSavedDirectory() { return []; }, async saveChunk() { writes++; } },
  } });
  await runner.start(batch.id, { mode: 'verifySaved' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const result = await store.getBatch(batch.id);
  assert.equal(queried, 1);
  assert.equal(writes, 0);
  assert.equal(result.resources[0].status, 'cloud_saved');
  assert.equal(result.resources[0].saveVerification.status, 'confirmed');
  assert.equal(result.resources[1].saveVerification, undefined, '本地记录不产生云端核验快照');
  assert.equal(result.resources[2].saveVerification.status, 'not_found');
});

test('云端查询超时会结束本轮并留下人工核对结果', async () => {
  const { store, batch } = fixture();
  batch.settings.delaySeconds = 0;
  batch.mode = 'auto'; batch.status = 'waiting';
  const row = batch.resources[0];
  Object.assign(row, { status: 'pending_confirmation', chunks: [{ id: 'c', status: 'pending', receipt: { taskId: 'slow' } }] });
  await store.putBatch(batch);
  const runner = createBatchRunner({ store, scanner: {}, verificationBudgetMs: 20, providers: {
    baidu: { async listSavedDirectory() { return new Promise(() => {}); } },
    quark: { async confirmChunk() { return { status: 'pending' }; } },
  } });
  await runner.start(batch.id, { mode: 'verifySaved' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const result = await store.getBatch(batch.id);
  assert.equal(result.resources[0].saveVerification.status, 'unconfirmed');
  assert.match(result.resources[0].saveVerification.message, /超时/);
  assert.equal(result.resources[0].status, 'needs_attention', '本轮核验结束后不再把旧任务挂在等待中');
  assert.equal(result.resources[0].retrySafe, false);
});

test('旧的待确认批次不会因耗尽确认次数再次等待', async () => {
  const { store, batch } = fixture();
  batch.settings.delaySeconds = 0;
  const row = batch.resources[0];
  Object.assign(row, { status: 'pending_confirmation', confirmAttempts: 5, chunks: [{ id: 'c', status: 'pending', receipt: null }] });
  batch.status = 'waiting'; batch.mode = 'auto';
  await store.putBatch(batch);
  const runner = createBatchRunner({ store, scanner: {}, providers: { baidu: { async saveChunk() { assert.fail('不能再次提交'); } } } });
  await runner.tick();
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
});

test('无可靠回执结束为需处理且不把空分段标成云端成功', async () => {
  const { store, batch } = fixture();
  batch.settings.delaySeconds = 0;
  batch.pages[0].status = 'done'; batch.mode = 'auto'; batch.status = 'running';
  const [unknown, empty] = batch.resources;
  Object.assign(unknown, { status: 'pending_confirmation', chunks: [{ id: 'c', status: 'pending', operationId: 'op-no-receipt' }], confirmAttempts: 0 });
  Object.assign(empty, { status: 'ready', chunks: [] });
  Object.assign(batch.resources[2], { mode: 'skip', status: 'skipped' });
  await store.putBatch(batch);
  const runner = createBatchRunner({ store, scanner: {}, providers: { baidu: { async saveChunk() { assert.fail('无回执不应重提交'); } }, quark: {} } });
  await runner.tick();
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const result = await store.getBatch(batch.id);
  assert.equal(result.resources[0].status, 'needs_attention');
  assert.equal(result.resources[0].retrySafe, false);
  assert.equal(result.resources[0].nextCheckAt, 0);
  assert.equal(result.resources[0].chunks[0].operationId, 'op-no-receipt');
  assert.equal(result.resources[1].status, 'needs_attention');
  assert.notEqual(result.resources[1].status, 'cloud_saved');
});

test('部分项目存在时保留对应分段证据；网络失败不是未找到', async () => {
  const { store, batch } = fixture();
  batch.settings.delaySeconds = 0; batch.mode = 'auto'; batch.status = 'waiting';
  Object.assign(batch.resources[0], { status: 'pending_confirmation', chunks: [
    { id: 'ok', status: 'pending', receipt: { taskId: 'ok' } }, { id: 'missing', status: 'pending' },
  ] });
  Object.assign(batch.resources[1], { mode: 'cloud', status: 'pending_confirmation', chunks: [
    { id: 'pending', status: 'pending', receipt: { taskId: 'pending' } }, { id: 'missing', status: 'pending' },
  ] });
  Object.assign(batch.resources[2], { mode: 'skip', status: 'skipped' });
  const row = batch.resources[0];
  row.expectedEntries = ['ok','missing'].map(id => ({id,name:id,kind:'file',bytes:'5'}));
  row.chunks.forEach((chunk,i) => { chunk.entryIds=[row.expectedEntries[i].id]; });
  await store.putBatch(batch);
  const runner = createBatchRunner({ store, scanner: {}, providers: {
    baidu: { async listSavedDirectory() { return [{id:'target',name:'ok',kind:'file',bytes:'5'}]; } },
    quark: { async listSavedDirectory() { throw new Error('目录暂时不可读'); } },
  } });
  await runner.start(batch.id, { mode: 'verifySaved' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const result = await store.getBatch(batch.id);
  assert.equal(result.resources[0].saveVerification.status, 'partial');
  assert.equal(result.resources[0].chunks[0].status, 'confirmed', '已经证实的分段需要留档，不能再转存');
  assert.equal(result.resources[1].saveVerification.status, 'unconfirmed');
});

test('PikPak 提交一次后没有可查任务，立即停止等待，不轮询也不重放', async () => {
  const {store, batch} = fixture(), row = batch.resources[0];
  Object.assign(row, {platform:'pikpak', url:'https://mypikpak.com/s/verify-test', mode:'cloud', status:'ready', chunks:[{id:'a',entryIds:['x'],status:'queued'}]});
  for (const rest of batch.resources.slice(1)) { rest.mode='skip'; rest.status='skipped'; }
  let writes = 0, reads = 0;
  await store.putBatch(batch);
  const runner = createBatchRunner({store,scanner:{},providers:{pikpak:{
    async saveChunk() { writes++; return {status:'pending', receipt:{platform:'pikpak',taskId:''}}; },
    async confirmChunk() { reads++; return {status:'pending'}; },
  }}});
  await runner.start(batch.id,{mode:'auto'});
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.deepEqual([writes,reads],[1,0]);
  assert.equal((await store.getBatch(batch.id)).resources[0].status,'needs_attention');
});
