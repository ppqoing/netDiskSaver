import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, normalizeBatch, addExtraction } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRunner } from '../batch/runner.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 合成 577 个独立来源，不读取或操作真实账号。
function scaleBatch(count = 577, settings = {}) {
  return createBatch({ windowId: 1, settings, tabs: Array.from({ length: count }, (_, index) => ({
    id: index + 1, url: 'https://fixture.test/' + index, title: '测试资源 ' + index,
  })) });
}

test('新批次默认恢复休眠标签，显式关闭和已有批次保持原值', () => {
  assert.equal(scaleBatch(1).settings.restoreDiscarded, true);
  assert.equal(scaleBatch(1, { restoreDiscarded: false }).settings.restoreDiscarded, false);
  const legacy = scaleBatch(1);
  delete legacy.settings.restoreDiscarded;
  assert.equal(normalizeBatch(legacy).settings.restoreDiscarded, undefined);
});

test('577 页关系归一化只线性读取已有组网址，仍返回独立快照', () => {
  const batch = scaleBatch();
  let reads = 0; // 统计真实关系查找的属性读取次数，而不是依赖机器速度设阈值。
  const clone = globalThis.structuredClone;
  globalThis.structuredClone = (value) => {
    const copy = clone(value);
    if (copy?.id === batch.id) for (const group of copy.groups) {
      const url = group.url;
      Object.defineProperty(group, 'url', { enumerable: true, get() { reads++; return url; } });
    }
    return copy;
  };
  try {
    const normalized = normalizeBatch(batch);
    assert.equal(normalized.groups.length, 577);
    normalized.groups[0].name = '独立修改';
    assert.notEqual(batch.groups[0].name, normalized.groups[0].name);
    assert.ok(reads <= 577 * 3, '组网址读取次数必须随页数线性增长，实际 ' + reads);
  } finally { globalThis.structuredClone = clone; }
});

test('577 页真实扫描保留逐步持久化、来源身份与单次派发，并记录耗时', async (context) => {
  const backend = memoryBackend(), counts = { get: 0, all: 0, put: 0 };
  const tracked = Object.fromEntries(Object.entries(backend).map(([name, operation]) => [name, async (...args) => {
    if (name in counts) counts[name]++;
    return operation(...args);
  }])); // 仅替换底层持久化介质，模型和调度器均使用正式实现。
  const store = createStore(tracked), batch = scaleBatch(), seen = new Set();
  await store.putBatch(batch);
  const clone = globalThis.structuredClone; // 对完整扫描统计真实克隆开销，防止再次叠加整批复制。
  counts.clone = 0;
  globalThis.structuredClone = (...args) => { counts.clone++; return clone(...args); };
  context.after(() => { globalThis.structuredClone = clone; });
  const runner = createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, { token, onProtection }) {
      assert.ok(!seen.has(page.id)); seen.add(page.id);
      await onProtection(true, page.tabId);
      return { status: 'done', token, tabId: page.tabId, extraction: {
        url: page.url, links: [{ url: 'https://pan.baidu.com/s/1Scale' + page.tabId }],
      } };
    },
  } });
  const start = performance.now();
  await runner.start(batch.id, { mode: 'scan' });
  while (runner.hasInflight(batch.id)) await new Promise(resolve => setImmediate(resolve));
  await runner.tick();
  const elapsed = performance.now() - start, saved = await store.getBatch(batch.id);
  assert.equal(saved.status, 'completed'); assert.equal(seen.size, 577);
  assert.equal(saved.resources.length, 577); assert.equal(saved.groups.length, 577);
  assert.ok(saved.pages.every(page => page.status === 'done' && page.attempts === 1 && !page.protected));
  assert.ok(saved.resources.every(row => row.sources.length === 1 && row.groupId === row.sources[0].pageId));
  assert.ok(counts.put >= 577 * 3 + 2, '认领、保护和提取结果均须等待持久化');
  assert.ok(counts.clone < 7000, '保持持久化的同时避免冗余整批克隆，实际 ' + counts.clone);
  context.diagnostic(JSON.stringify({ elapsedMs: Math.round(elapsed), counts }));
});

test('旧批次补组仍继承首条历史资源，重复网页片段合并且不改回执', () => {
  const batch = scaleBatch(2);
  batch.pages[1].url = batch.pages[0].url + '#other';
  const extracted = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Legacy' }] });
  extracted.resources[0].chunks = [{ receipt: { id: 'persisted' }, status: 'confirmed' }];
  extracted.resources[0].name = '原有名称'; extracted.resources[0].dirPath = '/原有目录';
  delete extracted.resources[0].groupId; delete extracted.groups;
  const normalized = normalizeBatch(extracted);
  assert.equal(normalized.groups.length, 1);
  assert.equal(normalized.groups[0].name, '原有名称'); assert.equal(normalized.groups[0].dirPath, '/原有目录');
  assert.equal(normalized.groups[0].pageIds.length, 2);
  assert.equal(normalized.resources[0].groupId, normalized.groups[0].id);
  assert.deepEqual(normalized.resources[0].chunks, [{ receipt: { id: 'persisted' }, status: 'confirmed' }]);
});
