import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, addExtraction, editGroup } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRunner } from '../batch/runner.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 还原旧批次：组目录已变更，但链接仍保留日期加原标题的历史路径。
function fixture() {
  let batch = createBatch({ windowId: 7, createdAt: '2026-10-29T00:00:00Z', settings: { delaySeconds: 0 },
    tabs: [{ id: 1, url: 'https://fixture.test/post', title: '网页完整标题' }] });
  batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Example?pwd=abcd' }] });
  batch.groups[0].dirPath = '/收藏/修改后的共用目录'; batch.groups[0].edited = true;
  batch.resources[0].dirPath = '/网盘快存/2026-10-29/网页完整标题';
  return batch;
}

// 有界等待正式调度器结束，失败时不让任务和计时器留在后台。
async function run(t, batch, providers) {
  const store = createStore(memoryBackend()); await store.putBatch(batch);
  const runner = createBatchRunner({ store, scanner: {}, providers });
  t.after(() => runner.stop(batch.id));
  await runner.start(batch.id, { mode: 'auto' });
  for (let attempt = 0; attempt < 400; attempt++) {
    const current = await store.getBatch(batch.id);
    if (current.status === 'completed') return current;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('目录测试的任务未能完成');
}

test('旧批次首次转存以组的新目录创建文件夹并提交，不使用链接缓存的原标题路径', async (t) => {
  const requests = []; // 仅模拟网络边界，执行真实百度适配器生成目录与转存请求。
  t.mock.method(globalThis, 'fetch', async (address, options = {}) => {
    const url = new URL(address), form = new URLSearchParams(options.body);
    let body; // 未声明的请求直接失败，防止测试误访问外部服务。
    if (url.pathname === '/share/verify') body = { errno: 0 };
    else if (url.pathname === '/share/list') body = { errno: 0, share_id: 11, uk: 22, list: [{ fs_id: 1, isdir: 0, size: 123, server_filename: '分享内文件.mp4' }] };
    else if (url.pathname === '/api/gettemplatevariable') body = { result: { bdstoken: 'test' } };
    else if (url.pathname === '/api/create') {
      requests.push({ kind: 'mkdir', path: form.get('path') }); body = { errno: 0, path: form.get('path') };
    } else if (url.pathname === '/share/transfer') {
      requests.push({ kind: 'transfer', path: form.get('path') }); body = { errno: 0, extra: { list: [{ to: form.get('path') + '/分享内文件.mp4' }] } };
    } else throw new Error('未声明请求：' + url.pathname);
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const previous = globalThis.chrome; // 隔离凭据边界，不读取用户 Cookie。
  globalThis.chrome = { cookies: { async get() { return { value: 'test' }; } } };
  t.after(() => { globalThis.chrome = previous; });
  const baidu = await import('../api/baidu.js?group-path-test');
  const saved = await run(t, fixture(), { baidu });
  assert.equal(saved.resources[0].status, 'cloud_saved');
  assert.deepEqual(requests, [
    { kind: 'mkdir', path: '/收藏' }, { kind: 'mkdir', path: '/收藏/修改后的共用目录' },
    { kind: 'transfer', path: '/收藏/修改后的共用目录' },
  ]);
  assert.equal(saved.resources[0].dirPath, '/收藏/修改后的共用目录');
  assert.equal(saved.resources[0].chunks[0].parameters.dirPath, '/收藏/修改后的共用目录');
  assert.equal(saved.resources[0].destination.path, '/收藏/修改后的共用目录');
});

test('已有已确认分段时保留首次提交目录，不混用新的组目录', async (t) => {
  const batch = fixture(), row = batch.resources[0], paths = []; // 人工构造旧快照差异，模拟恢复后的剩余分段。
  row.status = 'ready'; row.chunks = [
    { id: 'first', entryIds: ['1'], status: 'confirmed', operationId: 'submitted', parameters: { dirPath: row.dirPath } },
    { id: 'second', entryIds: ['2'], status: 'queued' },
  ];
  const saved = await run(t, batch, { baidu: { async saveChunk(parsed, options) {
    paths.push(options.dirPath); return { status: 'confirmed', confirmedCount: 1 };
  } } });
  assert.deepEqual(paths, ['/网盘快存/2026-10-29/网页完整标题']);
  assert.equal(saved.resources[0].dirPath, '/网盘快存/2026-10-29/网页完整标题');
  assert.equal(saved.resources[0].chunks[0].operationId, 'submitted');
});

test('本地记录首次保存也同步组目录，已完成记录不被重新执行', async (t) => {
  const batch = fixture(); batch.resources[0].mode = 'local';
  const saved = await run(t, batch, {});
  assert.equal(saved.resources[0].status, 'local_saved');
  assert.equal(saved.resources[0].dirPath, '/收藏/修改后的共用目录');
  saved.groups[0].dirPath = '/之后的目录';
  const repeated = await run(t, saved, {});
  assert.equal(repeated.resources[0].dirPath, '/收藏/修改后的共用目录');
});

test('共用目录中的反斜杠表示目录层级，不应被转成文件夹名的一部分', () => {
  const batch = fixture(), group = batch.groups[0];
  const changed = editGroup(batch, group.id, { dirPath: '\\收藏\\简短名称' }, group.version);
  assert.equal(changed.groups[0].dirPath, '/收藏/简短名称');
  assert.equal(changed.resources[0].dirPath, '/收藏/简短名称');
});
