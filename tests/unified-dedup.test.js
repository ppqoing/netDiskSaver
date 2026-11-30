import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { installPlatformMock, makeSnapshot } from './helpers/platform-mock.js';
import '../lib/auth-session.js';
import * as platform from '../api/pikpak.js';
import { createDedupService } from '../dedup/service.js';
import { createStore } from '../batch/store.js';
import { createBatch, addExtraction } from '../batch/model.js';
import { createBatchRunner } from '../batch/runner.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 合成浏览器只持有本测试的凭据、数据库与定时器，不接触个人网盘。
function environment(auth, responses) {
  const env = installPlatformMock('pikpak', auth, responses);
  Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange });
  chrome.alarms = { create() {}, clear() {} };
  chrome.runtime = { getManifest: () => ({ version: 'test' }) };
  chrome.downloads = { download: async () => 1 };
  return env;
}

// 模拟用户先读取当前视图，再点击开始。
async function startScan(service) {
  const { accountView } = await service.route({ type: 'GET_STATE' });
  return service.route({ type: 'START_SCAN', accountView });
}

test('开始和清除要求当前视图；同账号刷新保持，换号和后台重启均失效', async () => {
  const { service, storage } = driveFixture();
  const { accountView } = await service.route({ type: 'GET_STATE' });
  assert.ok(accountView);
  assert.equal(accountView.includes('user-1'), false);
  await platform.saveAuthSnapshot(makeSnapshot('pikpak', { accessToken: 'same-user' }));
  assert.equal((await service.route({ type: 'GET_STATE' })).accountView, accountView);
  const next = makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' });
  await platform.saveAuthSnapshot(next);
  for (const type of ['CLEAR_AUTH','START_SCAN']) assert.equal((await service.route({ type, accountView })).ok, false);
  assert.equal(storage.pikpak.auth.userId, 'new');
  const newerView = (await service.route({ type: 'GET_STATE' })).accountView;
  const recovered = createDedupService(chrome);
  assert.equal((await recovered.route({ type: 'CLEAR_AUTH', accountView: newerView })).ok, false);
  assert.equal(storage.pikpak.auth.userId, 'new');
});

test('清除消息已验票但存储发生换号时不能清除新会话', async () => {
  const { service, storage } = driveFixture();
  const { accountView } = await service.route({ type: 'GET_STATE' });
  const originalGet = chrome.storage.local.get;
  chrome.storage.local.get = async key => {
    if (key === 'pikpakDashboardState') {
      chrome.storage.local.get = originalGet;
      await platform.saveAuthSnapshot(makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' }));
    }
    return originalGet(key);
  };
  assert.equal((await service.route({ type: 'CLEAR_AUTH', accountView })).ok, false);
  assert.equal(storage.pikpak.auth.userId, 'new');
});

test('单页快存读完目录列表后换号，不创建目录且不提交', async () => {
  let submissions = 0;
  const { requests } = environment(makeSnapshot('pikpak'), [
    { pass_code_token: 'share' }, { files: [{ id:'one',kind:'drive#file',name:'示例',size:'1' }] },
    async () => { await platform.saveAuthSnapshot(makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' })); return { files: [] }; },
    { id: 'new-folder' }, {},
  ]);
  await assert.rejects(platform.saveOne({ shareId: 'share' }, '/target', null, () => { submissions++; }), /账号|会话/);
  assert.equal(requests.length, 3);
  assert.equal(submissions, 0);
});

test('批次检查和提交之间换号或遗失账号标记，未发出后续请求', async () => {
  const { requests } = environment(makeSnapshot('pikpak'), [
    { pass_code_token: 'share' }, { files: [{ id: 'one', size: '1' }] },
    { pass_code_token: 'share' }, { files: [{ id: 'one' }] }, {},
  ]);
  const parsed = { shareId: 'share' };
  const { inspectionKey } = await platform.inspectShare(parsed);
  await platform.saveAuthSnapshot(makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' }));
  for (const binding of [inspectionKey, undefined]) {
    await assert.rejects(platform.saveChunk(parsed, { entryIds: ['one'], dirPath: '/', inspectionKey: binding }), /账号|校验/);
  }
  assert.equal(requests.length, 2);
});

test('真实批次调度在检查完成后换号，停在需处理且不重试旧分段', async () => {
  const { requests } = environment(makeSnapshot('pikpak'), [
    { pass_code_token: 'share' }, { files: [{ id: 'one', size: '1' }] },
  ]);
  const store = createStore(memoryBackend());
  const initial = createBatch({ windowId: 1, tabs: [{ id: 1, url: 'https://example.test/post' }] });
  initial.settings.pikpakLocal = false;
  const batch = addExtraction(initial, initial.pages[0].id, { links: [{ url: 'https://mypikpak.com/s/example' }], url: initial.pages[0].url });
  await store.putBatch(batch);
  let switched = false;
  const runner = createBatchRunner({ store, scanner: {}, providers: { pikpak: platform }, notify: async () => {
    const row = (await store.getBatch(batch.id)).resources[0];
    if (!switched && row.status === 'ready') {
      switched = true;
      await platform.saveAuthSnapshot(makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' }));
    }
  } });
  await runner.start(batch.id);
  let row;
  for (let i = 0; i < 200; i++) {
    row = (await store.getBatch(batch.id)).resources[0];
    if (['failed','needs_attention'].includes(row.status)) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(switched, true);
  assert.ok(row.inspectionKey);
  assert.equal(row.status, 'needs_attention');
  assert.equal(requests.length, 2);
});

test('快存提交回调只在实际转存前同步触发，且先于发送', async () => {
  const sequence = [];
  environment(makeSnapshot('pikpak'), [{ pass_code_token: 'share' }, { files: [{ id:'one',kind:'drive#file',name:'示例',size:'1' }] }, {files:[]}, () => {
    sequence.push('发出'); return {};
  }, {files:[]}]);
  const result = await platform.saveOne({ shareId: 'share' }, '/', null, () => sequence.push('提交前'));
  assert.deepEqual(sequence, ['提交前','发出']);
  assert.equal(result.pending, true);
});

test('旧刷新晚到不会清除或覆盖刚同步的账号', async () => {
  const next = makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' });
  const { storage } = environment(makeSnapshot('pikpak', { accessExpiresAt: 0 }), [
    async () => { await platform.saveAuthSnapshot(next); return { error_code: 7 }; },
  ]);
  assert.equal((await platform.checkLogin()).ok, false);
  assert.equal(storage.pikpak.auth?.userId, 'new');
});

test('快存接口错误回给页面时不含原始会话、设备或凭据', async () => {
  const auth = makeSnapshot('pikpak', { refreshToken: 'secret-refresh', sessionId: 'private-session-device' });
  environment(auth, [{ error_code: 99, error_description: 'bad field ' + auth.refreshToken }]);
  const value = JSON.stringify(await platform.checkLogin());
  for (const secret of [auth.refreshToken, auth.deviceId, auth.sessionId]) assert.equal(value.includes(secret), false);
});

// 等待后台真正写入数据库，不依赖定时器顺序。
async function waitForState(service, matches) {
  for (let i = 0; i < 200; i++) {
    const state = await service.route({ type: 'GET_STATE' });
    if (matches(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('后台任务未抵达预期状态');
}

// 两个服务端校验相同的文件；默认策略应只选择第二个。
function driveFixture(onDetail, onTrash) {
  const env = environment(makeSnapshot('pikpak'), []);
  const files = ['a','b','unique'].map(id => ({ id, name: id, kind: 'drive#file', size: '7',
    phase: 'PHASE_TYPE_COMPLETE', hash: id === 'unique' ? 'other' : 'abc', trashed: false }));
  const log = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    log.push({ path, auth: options.headers.Authorization });
    if (path === '/drive/v1/files') return Response.json({ files });
    if (path === '/drive/v1/files/b') { await onDetail?.(); return Response.json(files[1]); }
    if (path.endsWith(':batchTrash')) { await onTrash?.(); return Response.json({}); }
    throw new Error('意外请求');
  };
  return { ...env, log, service: createDedupService(chrome) };
}

test('确认绑定选择，回收失联后重启及重试不再发送；未知项可定位', async () => {
  const { log, service } = driveFixture(null, () => { throw new Error('连接中断'); });
  const { scanId } = await startScan(service);
  await waitForState(service, state => state.scan?.status === 'ready');
  const send = (type, args) => service.route({ type, scanId, ...args });
  assert.equal((await send('SET_FILE_SELECTION', { fileId: 'unique', selected: true })).ok, false);
  assert.equal((await send('START_TRASH')).ok, false);
  const first = await send('GET_DELETE_PREVIEW');
  assert.deepEqual(first.paths, ['/b']);
  await send('CLEAR_SELECTION');
  assert.equal((await send('START_TRASH', { confirmationId: first.confirmationId })).ok, false);
  await send('SET_FILE_SELECTION', { fileId: 'b', selected: true });
  const { confirmationId } = await send('GET_DELETE_PREVIEW');
  const { jobId } = await send('START_TRASH', { confirmationId });
  assert.equal((await send('START_TRASH', { confirmationId })).ok, false);
  await waitForState(service, state => state.job?.status === 'failed');
  const recovered = createDedupService(chrome);
  await recovered.recover();
  assert.equal((await recovered.route({ type: 'RETRY_FAILED_TRASH', scanId, jobId })).ok, false);
  const groups = (await send('LIST_GROUPS')).groups;
  assert.equal(groups[0].members.find(item => item.id === 'b').trashStatus, 'submission-unknown');
  assert.equal(log.filter(row => row.path.endsWith(':batchTrash')).length, 1);
});

test('复核与回收间官方换号，旧扫描与勾选不可继续，新账号不收到旧文件请求', async () => {
  const next = makeSnapshot('pikpak', { userId: 'new', sessionId: 'new', accessToken: 'new-access' });
  const { log, service } = driveFixture(() => platform.saveAuthSnapshot(next));
  const { scanId } = await startScan(service);
  await waitForState(service, state => state.scan?.status === 'ready');
  const { confirmationId } = await service.route({ type: 'GET_DELETE_PREVIEW', scanId });
  const { jobId } = await service.route({ type: 'START_TRASH', confirmationId, scanId });
  await waitForState(service, state => state.accountChanged);
  const recovered = createDedupService(chrome);
  await recovered.authChanged();
  await recovered.handleAlarm({ name: 'pikpak-job:' + jobId });
  const current = await recovered.route({ type: 'GET_STATE', scanId, jobId });
  assert.equal(current.scan, null);
  assert.equal((await recovered.route({ type: 'LIST_GROUPS', scanId })).ok, false);
  assert.equal(log.some(row => row.path.endsWith(':batchTrash') || row.auth === 'Bearer new-access'), false);
});

test('无法确认账号时，恢复、闹钟和主动扫描都不发送请求', async () => {
  const { requests } = environment(null, []);
  const { createDedupService } = await import('../dedup/service.js');
  const service = createDedupService(chrome);
  await service.recover();
  await service.authChanged();
  await service.handleAlarm({ name: 'pikpak-job:old' });
  assert.equal((await service.route({ type: 'START_SCAN' })).ok, false);
  assert.equal((await service.route({ type: 'GET_STATE' })).authenticated, false);
  assert.deepEqual(requests, []);
});

test('官网无法确认登录后不再使用旧身份，即便重新同步同账号也必须重扫', async () => {
  const { service } = driveFixture();
  const { scanId } = await startScan(service);
  await waitForState(service, state => state.scan?.status === 'ready');
  await platform.saveAuthIssue({ reason: 'missing_snapshot' });
  await service.authChanged();
  assert.equal((await service.route({ type: 'GET_STATE' })).authenticated, false);
  await platform.saveAuthSnapshot(makeSnapshot('pikpak'));
  assert.equal((await service.route({ type: 'LIST_GROUPS', scanId })).ok, false);
});

test('快存和扫描并发遇到过期凭据，只共享一次刷新并保持原扫描归属', async () => {
  const { storage } = environment(makeSnapshot('pikpak', { accessExpiresAt: 0 }), []);
  const before = platform.dedupOwner(storage.pikpak);
  let refreshCount = 0;
  globalThis.fetch = async url => {
    if (String(url).includes('/auth/token')) {
      refreshCount++;
      await new Promise(resolve => setTimeout(resolve, 5));
      return Response.json({ access_token: 'fresh', sub: 'user-1' });
    }
    return Response.json({ files: [], quota: {} });
  };
  const [login, page] = await Promise.all([platform.checkLogin(), platform.createDedupClient(chrome, before).listFolderPage({})]);
  assert.equal(login.ok, true);
  assert.deepEqual(page.files, []);
  assert.equal(platform.dedupOwner(storage.pikpak), before);
  assert.equal(refreshCount, 1);
});
