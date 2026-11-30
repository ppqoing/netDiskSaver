import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../batch/store.js';
// 模拟权限句柄含函数，不能结构化克隆；真实句柄持久化另由浏览器测试覆盖。
function handleStore() {
  const handles = new Map(); // 只替代文件句柄的系统边界，业务存储保持真实。
  return createStore({ get: async (_table, key) => handles.get(key), put: async (_table, key, value) => handles.set(key, value) });
}

// 删除权限检查、把选择与授权绑定或误清旧句柄，均应由下列行为回归捕获。
test('选择保存待授权句柄，取消保留旧选择，授权严格使用读写模式且重开可恢复', async () => {
  const module = await import('../workbench/record-files.js').catch(() => ({}));
  assert.equal(typeof module.createRecordFiles, 'function', '缺少设置与批次共享的文件配置');
  const store = handleStore(), marks = [], calls = [];
  let permission = 'prompt', cancel = false;
  const handle = { name: '测试映射.txt', async queryPermission(options) { assert.deepEqual(options, { mode: 'readwrite' }); return permission; },
    requestPermission(options) { calls.push(options); return Promise.resolve(permission); },
    getFile() { assert.fail('配置阶段不得读取文件'); }, createWritable() { assert.fail('配置阶段不得写入文件'); } };
  const environment = { showOpenFilePicker() { if (cancel) throw new DOMException('取消', 'AbortError'); return Promise.resolve([handle]); } };
  const files = module.createRecordFiles({ handleStore: store, environment, storage: { set: async value => marks.push(value) } });
  assert.equal((await files.getState('mapping')).permission, 'unselected');
  await files.selectFile('mapping');
  assert.equal(calls.length, 0, '选择不能自动弹授权');
  assert.equal((await files.getState('mapping')).permission, 'prompt');
  cancel = true;
  await assert.rejects(files.selectFile('mapping'), { name: 'AbortError' });
  assert.equal((await files.getState('mapping')).name, '测试映射.txt');
  const denied = files.requestPermission('mapping');
  assert.deepEqual(calls, [{ mode: 'readwrite' }], '申请必须直接保留点击调用链');
  assert.equal((await denied).permission, 'prompt');
  permission = 'granted';
  assert.equal((await files.requestPermission('mapping')).permission, 'granted');
  const reopened = module.createRecordFiles({ handleStore: store, environment, storage: { set: async value => marks.push(value) } });
  assert.equal((await reopened.getState('mapping')).permission, 'granted');
  assert.equal((await reopened.getState('other')).permission, 'unselected');
  assert.ok(marks.length >= 2);
  assert.ok(marks.every(value => typeof value['recordFiles.changed'] === 'string' && Object.keys(value).length === 1), '通知中不得泄漏句柄');
});

test('拒绝和不支持文件权限时保留已选文件，并提供独立状态', async () => {
  const module = await import('../workbench/record-files.js').catch(() => ({}));
  assert.equal(typeof module.createRecordFiles, 'function');
  const store = handleStore();
  await store.setHandle('mapping', { name: '不支持.txt' });
  const files = module.createRecordFiles({ handleStore: store, environment: {}, storage: null });
  assert.equal((await files.getState('mapping')).permission, 'unsupported');
  await assert.rejects(files.selectFile('mapping'), /不支持/);
  assert.equal((await files.getState('mapping')).name, '不支持.txt');
  await store.setHandle('other', { name: '拒绝.txt', queryPermission: async () => 'denied', requestPermission: async () => 'denied' });
  await files.getState('other');
  assert.equal((await files.requestPermission('other')).permission, 'denied');
  assert.equal((await files.getState('other')).name, '拒绝.txt');
});

test('批次选择并授权被拒绝时保留以前配置的目标', async () => {
  const { createRecordFiles } = await import('../workbench/record-files.js');
  const store = handleStore();
  await store.setHandle('mapping', { name: '以前的文件.txt' });
  const files = createRecordFiles({ handleStore: store, storage: null, environment: {
    showOpenFilePicker: async () => [{ name: '拒绝的新文件.txt', requestPermission: async () => 'denied' }],
  } });
  await assert.rejects(files.selectFile('mapping', { authorize: true }), /保留原文件/);
  assert.equal((await files.getState('mapping')).name, '以前的文件.txt');
});
