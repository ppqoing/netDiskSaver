import test from 'node:test';
import assert from 'node:assert/strict';

// 这组测试防止分页截断、目录重复计数及大整数丢精度；读取器替代真实网盘网络。
const mod = await import('../lib/share-inventory.js').catch(() => ({}));

test('完整读取 205 个顶层项，递归大小不与目录重复计数', async () => {
  assert.equal(typeof mod.collectInventory, 'function');
  const files = Array.from({ length: 204 }, (_, i) => ({ id: String(i), kind: 'file', bytes: '10' })); // 2040 字节。
  files.push({ id: 'folder', kind: 'folder', bytes: '999999' }); // 目录表面大小不能当作递归总量。
  const result = await mod.collectInventory({ readPage: async ({ parentId, cursor }) => {
    if (parentId) return { items: [{ id: 'child', kind: 'file', bytes: '60' }], nextCursor: null, complete: true };
    const start = Number(cursor || 0); // 模拟真实分页游标。
    return { items: files.slice(start, start + 100), nextCursor: start + 100 < files.length ? String(start + 100) : null, complete: true };
  } });
  assert.equal(result.entries.length, 205);
  assert.equal(result.inventoryComplete, true);
  assert.equal(result.size.bytes, '2100');
  assert.equal(result.size.status, 'complete');
});

test('子目录无权限不会把已知大小清零，也不谎称完整', async () => {
  assert.equal(typeof mod.collectInventory, 'function');
  const result = await mod.collectInventory({ readPage: async ({ parentId }) => {
    if (parentId) throw new Error('无权限');
    return { items: [{ id: 'a', kind: 'file', bytes: '8' }, { id: 'b', kind: 'folder' }], complete: true };
  } });
  assert.equal(result.inventoryComplete, true);
  assert.equal(result.size.bytes, '8');
  assert.equal(result.size.status, 'partial');
  assert.equal(result.size.unknownCount, 1);
});

test('重复分页与目录环有界停止，根清单标记为不完整', async () => {
  assert.equal(typeof mod.collectInventory, 'function');
  let calls = 0; // 错误服务端不能造成无限循环。
  const result = await mod.collectInventory({ readPage: async () => {
    calls += 1;
    return { items: [{ id: 'a', kind: 'folder' }], nextCursor: 'same', complete: true };
  } });
  assert.ok(calls < 6);
  assert.equal(result.inventoryComplete, false);
  assert.notEqual(result.size.status, 'complete');
});

test('大小保留超出 JS 安全整数的精度，非法或缺失数值为未知', async () => {
  assert.equal(typeof mod.collectInventory, 'function');
  const result = await mod.collectInventory({ readPage: async () => ({ items: [
    { id: 'a', kind: 'file', bytes: '9007199254740993' }, { id: 'b', kind: 'file', bytes: null },
  ], complete: true }) });
  assert.equal(result.size.bytes, '9007199254740993');
  assert.equal(result.size.status, 'partial');
  assert.equal(result.size.unknownCount, 1);
});
