import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileWriter } from '../batch/file-writer.js';
import { createBatch, recoverBatch } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRouter } from '../batch/router.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 只替代文件系统；状态、迁移、租约、日志均使用真实后台实现。
async function fixture(rows = [{ id: 'p', platform: 'pikpak', mode: 'local', url: 'https://mypikpak.com/s/example', pwd: '12ab' }]) {
  const batch = createBatch({ id: 'batch', windowId: 7, tabs: [] });
  batch.resources = rows.map(row => ({ name: '测试资源', status: 'local_saved', fileStatus: 'pending', recordedAt: '2026-10-31 10:00:00', size: { status: 'unknown', bytes: '0', unknownCount: 1 }, chunks: [], sources: [], ...row }));
  const store = createStore(memoryBackend()); await store.putBatch(batch);
  const liveTabs = new Set([10]); // 模拟仍存在的控制台标签，用于验证关闭和刷新后的租约恢复。
  const route = createBatchRouter({ browser: { runtime: { id: 'abc' }, tabs: { async get(id) { if (!liveTabs.has(id)) throw new Error('标签已关闭'); return { id }; } } }, store, runner: { hasInflight: () => false }, scanner: {} });
  const sender = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html', tab: { id: 10 } };
  const output = { mapping: '', other: '' }, permission = { mapping: 'granted', other: 'granted' }, failure = {};
  let active = 0, peak = 0; // 验证写入串行，文件长度使用真实字节数。
  const handles = Object.fromEntries(['mapping', 'other'].map(kind => [kind, {
    name: kind + '.txt',
    async queryPermission() { if (permission[kind] instanceof Error) throw permission[kind]; return permission[kind]; },
    async getFile() { return new Blob([output[kind]]); },
    async createWritable() {
      active++; peak = Math.max(active, peak); let line = '', closed = false;
      const finish = () => { if (!closed) { active--; closed = true; } };
      return {
        async seek(size) { assert.equal(size, new Blob([output[kind]]).size); },
        async write(value) { if (failure[kind] === 'write') throw new Error('写入连接中断'); line += value; },
        async close() { output[kind] += line; finish(); if (failure[kind] === 'close') throw new Error('提交响应丢失'); },
        async abort() { finish(); },
      };
    },
  }]));
  const writer = createFileWriter({ sendCommand: message => route(message, sender), handleStore: { getHandle: async kind => handles[kind] } });
  return { writer, output, permission, failure, store, liveTabs, get peak() { return peak; }, getBatch: () => store.getBatch(batch.id) };
}

test('所有已保存链接进入映射，本地 PikPak、迅雷、磁力额外进入第三方文件', async () => {
  const env = await fixture([
    { id: 'p', platform: 'pikpak', mode: 'local', url: 'https://mypikpak.com/s/example', pwd: '12ab' },
    { id: 'x', platform: 'xunlei', mode: 'local', url: 'https://pan.xunlei.com/s/example', pwd: 'xy12' },
    { id: 'm', platform: 'magnet', mode: 'local', url: 'magnet:?xt=urn:btih:0123456789012345678901234567890123456789' },
    { id: 'b', platform: 'baidu', mode: 'cloud', status: 'cloud_saved', url: 'https://pan.baidu.com/s/1example', pwd: 'ab12' },
  ]);
  await Promise.all([env.writer.drain('batch'), env.writer.drain('batch')]); await env.writer.drain('batch');
  assert.equal(env.output.mapping.trim().split('\n').length, 4); assert.equal(env.output.other.trim().split('\n').length, 3);
  assert.ok(env.output.mapping.includes('https://mypikpak.com/s/example | 提取码:12ab'));
  assert.ok(env.output.other.includes('https://mypikpak.com/s/example?pwd=12ab'));
  assert.ok(env.output.other.includes('https://pan.xunlei.com/s/example?pwd=xy12'));
  assert.equal(env.output.other.includes('pan.baidu'), false); assert.equal(env.peak, 1);
  assert.ok((await env.getBatch()).resources.every(row => row.fileStatus === 'written')); await env.writer.stop();
});

test('映射未授权仍写第三方，手动重试只补缺失文件', async () => {
  const env = await fixture(); env.permission.mapping = 'prompt';
  await env.writer.drain('batch'); await env.writer.drain('batch');
  let row = (await env.getBatch()).resources[0];
  assert.equal(row.fileWrites?.mapping.status, 'needs_permission'); assert.equal(row.fileWrites?.other.status, 'written');
  assert.ok((await env.getBatch()).logs.some(entry => entry.message.includes('映射文件') && entry.message.includes('待选择/授权')), '日志应指出未成功的是哪个文件');
  const originalOther = env.output.other; env.permission.mapping = 'granted'; await env.writer.retry('batch', 'p');
  row = (await env.getBatch()).resources[0];
  assert.equal(row.fileStatus, 'written'); assert.equal(env.output.other, originalOther);
  assert.equal(env.output.mapping.trim().split('\n').length, 1); await env.writer.stop();
});

test('提交响应丢失不自动重写，手动重试核对固定文本避免重复', async () => {
  const env = await fixture(); env.failure.mapping = 'close';
  await env.writer.drain('batch'); const original = env.output.mapping;
  assert.equal((await env.getBatch()).resources[0].fileWrites?.mapping.status, 'unknown');
  await env.writer.drain('batch'); assert.equal(env.output.mapping, original);
  await env.store.updateBatch('batch', batch => { batch.resources[0].name = '后来修改的备注'; return batch; });
  delete env.failure.mapping; await env.writer.retry('batch', 'p');
  assert.equal(env.output.mapping, original); assert.equal((await env.getBatch()).resources[0].fileStatus, 'written'); await env.writer.stop();
});

test('单条手动保存不处理其他链接，权限失效给出状态', async () => {
  const env = await fixture([{ id: 'one', platform: 'baidu', mode: 'local', url: 'https://pan.baidu.com/s/1one' }, { id: 'two', platform: 'baidu', mode: 'local', url: 'https://pan.baidu.com/s/1two' }]);
  env.permission.other = new Error('授权失效');
  assert.equal(typeof env.writer.retry, 'function');
  await env.writer.retry('batch', 'one');
  assert.ok(env.output.mapping.includes('1one')); assert.equal(env.output.mapping.includes('1two'), false);
  assert.equal((await env.getBatch()).resources[0].fileWrites.other.status, 'needs_permission');
  assert.equal((await env.getBatch()).resources[1].fileStatus, 'pending'); await env.writer.stop();
});

test('写入失败但尚未提交时，手动重试补写一次且保留另一文件', async () => {
  const env = await fixture(); env.failure.mapping = 'write'; await env.writer.drain('batch');
  assert.equal(env.output.mapping, ''); const other = env.output.other;
  assert.equal((await env.getBatch()).resources[0].fileWrites.mapping.status, 'unknown');
  delete env.failure.mapping; await env.writer.retry('batch', 'p'); await env.writer.retry('batch', 'p');
  assert.equal(env.output.mapping.trim().split('\n').length, 1); assert.equal(env.output.other, other); await env.writer.stop();
});

test('旧单文件成功记录只补写新规则缺失的文件', async () => {
  const env = await fixture([{ id: 'p', platform: 'pikpak', mode: 'local', url: 'https://mypikpak.com/s/old', fileStatus: 'written' }, { id: 'b', platform: 'baidu', mode: 'local', url: 'https://pan.baidu.com/s/1old', fileStatus: 'written' }]);
  env.output.mapping = '旧百度记录\n'; env.output.other = '旧PikPak记录\n'; await env.writer.drain('batch');
  assert.ok(env.output.mapping.startsWith('旧百度记录\n')); assert.ok(env.output.mapping.includes('mypikpak'));
  assert.ok(env.output.other.startsWith('旧PikPak记录\n')); assert.ok(env.output.other.includes('pan.baidu'));
  assert.equal(env.output.mapping.trim().split('\n').length, 2); assert.equal(env.output.other.trim().split('\n').length, 2); await env.writer.stop();
});

test('后台恢复只将在途文件标为待核对，保留另一文件成功状态', async () => {
  const env = await fixture();
  await env.store.updateBatch('batch', batch => {
    batch.resources[0].fileWrites = { mapping: { status: 'writing', line: '固定记录\n' }, other: { status: 'written' } };
    batch.resources[0].fileStatus = 'writing'; return batch;
  });
  const row = recoverBatch(await env.getBatch()).resources[0];
  assert.equal(row.fileWrites.mapping.status, 'unknown'); assert.equal(row.fileWrites.other.status, 'written'); await env.writer.stop();
});

for (const closed of [false, true]) {
  test(`${closed ? '关闭' : '刷新'}宿主后仅剩写入中记录仍能恢复，手动核对不重复追加`, async () => {
    const env = await fixture([{ id: 'p', platform: 'baidu', mode: closed ? 'cloud' : 'local', status: closed ? 'cloud_saved' : 'local_saved', url: 'https://pan.baidu.com/s/1recovery' }]);
    env.output.mapping = '已提交的固定记录\n'; env.output.other = '已完成第三方记录\n';
    await env.store.updateBatch('batch', batch => {
      batch.fileLease = { owner: 'old-host', tabId: closed ? 99 : 10, token: 'old-token' };
      batch.resources[0].fileWrites = { mapping: { status: 'writing', line: env.output.mapping }, other: { status: 'written' } };
      batch.resources[0].fileStatus = 'writing'; return batch;
    });
    if (!closed) {
      await env.writer.drain('batch'); // 自动恢复只标为待核对，不自动重放不明写入。
      assert.equal((await env.getBatch()).resources[0].fileWrites.mapping.status, 'unknown');
      assert.equal((await env.getBatch()).fileLease, null);
    }
    await env.writer.retry('batch', 'p'); // 关闭场景直接重试，必须使用租约回收后的新快照。
    assert.equal((await env.getBatch()).resources[0].fileStatus, 'written');
    assert.equal((await env.getBatch()).fileLease, null);
    assert.equal(env.output.mapping, '已提交的固定记录\n'); assert.equal(env.output.other, '已完成第三方记录\n');
    await env.writer.stop();
  });
}

test('另一个仍存活的宿主写入时，不回收租约或改写文件', async () => {
  const env = await fixture(); env.liveTabs.add(99);
  await env.store.updateBatch('batch', batch => {
    batch.fileLease = { owner: 'live-host', tabId: 99, token: 'live-token' };
    batch.resources[0].fileWrites = { mapping: { status: 'writing' }, other: { status: 'written' } };
    batch.resources[0].fileStatus = 'writing'; return batch;
  });
  await assert.rejects(env.writer.retry('batch', 'p'), /另一个控制台正在写入/);
  assert.equal((await env.getBatch()).fileLease.token, 'live-token');
  assert.equal((await env.getBatch()).resources[0].fileWrites.mapping.status, 'writing');
  assert.equal(env.output.mapping, ''); assert.equal(env.output.other, ''); await env.writer.stop();
});

test('选择现有文件不提前写入，新建才调用创建选择器', async (t) => {
  const previous = { open: globalThis.showOpenFilePicker, save: globalThis.showSaveFilePicker };
  t.after(() => { globalThis.showOpenFilePicker = previous.open; globalThis.showSaveFilePicker = previous.save; });
  const calls = [], saved = new Map();
  const handle = { name: '原文件.txt', async requestPermission() { return 'granted'; }, async createWritable() { assert.fail('选择时不能写文件'); } };
  globalThis.showOpenFilePicker = async () => { calls.push('open'); return [handle]; };
  globalThis.showSaveFilePicker = async () => { calls.push('new'); return handle; };
  const writer = createFileWriter({ sendCommand: async () => ({}), handleStore: { async setHandle(kind, value) { saved.set(kind, value); } } });
  await writer.selectFile('mapping'); await writer.selectFile('other', { create: true });
  assert.deepEqual(calls, ['open', 'new']); assert.equal(saved.get('mapping'), handle); await writer.stop();
});
