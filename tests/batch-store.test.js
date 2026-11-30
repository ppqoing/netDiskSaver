import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryBackend } from './helpers/batch-fixtures.js';
const mod = await import('../batch/store.js').catch(() => ({}));

test('并发状态更新都被保存，失败的更新不污染后续请求', async () => {
  assert.equal(typeof mod.createStore, 'function');
  const store = mod.createStore(memoryBackend()); // 执行正式串行更新逻辑。
  await store.putBatch({ id: 'b', revision: 0, rows: [] });
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.updateBatch('b', (batch) => { batch.rows.push(index); return batch; })));
  await assert.rejects(store.updateBatch('b', () => { throw new Error('无效修改'); }), /无效/);
  const value = await store.updateBatch('b', (batch) => { batch.rows.push(20); return batch; });
  assert.equal(value.rows.length, 21);
  assert.equal(value.revision, 21);
});

test('本地记录按批次资源 ID 幂等入库，删除批次不影响其他批次与文件句柄', async () => {
  assert.equal(typeof mod.createStore, 'function');
  const store = mod.createStore(memoryBackend());
  await store.putBatch({ id: 'a' }); await store.putBatch({ id: 'b' });
  await store.putLocalRecord({ batchId: 'a', resourceId: 'r', name: 'first' });
  await store.putLocalRecord({ batchId: 'a', resourceId: 'r', name: 'second' });
  await store.putLocalRecord({ batchId: 'b', resourceId: 'r', name: 'keep' });
  await store.setHandle('mapping', { name: 'test.txt' });
  assert.equal((await store.listLocalRecords('a')).length, 1);
  await store.deleteBatch('a');
  assert.equal((await store.listLocalRecords('a')).length, 0);
  assert.equal((await store.listLocalRecords('b')).length, 1);
  assert.equal((await store.getHandle('mapping')).name, 'test.txt');
});
