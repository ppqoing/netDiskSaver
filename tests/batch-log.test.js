import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, addExtraction } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRouter } from '../batch/router.js';
import { memoryBackend } from './helpers/batch-fixtures.js';
const log = await import('../batch/activity-log.js').catch(() => ({}));

function fixture() {
  const batch = createBatch({ windowId: 7, tabs: [{ id: 1, url: 'https://forum.test/source', title: '测试资源' }] });
  return addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test', pwd: 'PW987' }], archivePwd: 'ZIP789' });
}

test('只读网盘核验单独记日志，能定位原组且不会把核验异常写成保存失败', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  await store.updateBatch(batch.id, current => {
    current.mode = 'verifySaved'; current.status = 'running';
    current.resources[0].saveVerification = {runId:'本轮', status:'unconfirmed', message:'回执不可用 PW987'};
    return current;
  });
  const value = await store.getBatch(batch.id), entry = value.logs.find(item => item.stage === '网盘核验');
  assert.equal(entry?.level, 'warn');
  assert.match(log.formatLog(entry, value), /组 1 \/ 链接 1.*回执不可用/);
  assert.doesNotMatch(JSON.stringify(value.logs), /PW987|保存失败/);
});

// 购买页状态不变时，持久日志仍需反映真实进度，并隐藏站点返回的敏感信息。
test('购买子阶段分别记录准备、授权等待、解锁待提取和失败', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  for (const state of ['preparing', 'submitted', 'done', 'failed']) {
    await store.updateBatch(batch.id, (value) => {
      value.pages[0].status = 'purchasing';
      value.pages[0].purchase = { state, message: state === 'failed' ? '余额不足 PW987 https://forum.test/?token=SECRET' : '' };
      return value;
    });
  }
  const entries = (await store.getBatch(batch.id)).logs.filter((entry) => entry.stage === '购买');
  assert.equal(entries.length, 4);
  assert.ok(entries.every((entry) => entry.pageId === batch.pages[0].id));
  assert.match(entries[0].message, /准备.*原页.*弹窗/);
  assert.match(entries[1].message, /授权.*等待.*站点.*结果/);
  assert.doesNotMatch(entries[1].message, /已扣费|购买成功/);
  assert.match(entries[2].message, /已解锁.*等待.*提取/);
  assert.match(entries[3].message, /失败.*余额不足/);
  assert.equal(entries[3].level, 'error');
  assert.doesNotMatch(JSON.stringify(entries), /PW987|SECRET|https:/);
});

test('状态写入产生持久日志，扫描和校验失败可定位到来源和链接', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  await store.updateBatch(batch.id, (value) => { value.status = 'running'; value.pages[0].status = 'loading'; return value; });
  await store.updateBatch(batch.id, (value) => { value.pages[0].status = 'failed'; value.pages[0].error = '页面提取超时'; return value; });
  await store.updateBatch(batch.id, (value) => { value.resources[0].validation = { status: 'failed', message: '提取码错误' }; return value; });
  const saved = await store.getBatch(batch.id);
  assert.ok(saved.logs?.some((entry) => entry.stage === '扫描' && entry.pageId === batch.pages[0].id && entry.level === 'error' && entry.message.includes('提取超时')));
  assert.ok(saved.logs.some((entry) => entry.stage === '校验' && entry.resourceId === batch.resources[0].id && entry.message.includes('提取码错误')));
});

test('日志脱敏密码、URL 查询令牌、Cookie 和 Authorization', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  await store.updateBatch(batch.id, (value) => {
    value.resources[0].status = 'failed';
    value.resources[0].error = '请求失败 PW987 ZIP789 https://pan.baidu.com/s/1Test?pwd=PW987&stoken=TOKEN987\nCookie: SID=SESSION789\nAuthorization: Bearer AUTH789';
    return value;
  });
  const logs = (await store.getBatch(batch.id)).logs;
  assert.ok(logs?.some((entry) => entry.level === 'error'));
  assert.doesNotMatch(JSON.stringify(logs), /PW987|ZIP789|TOKEN987|SESSION789|AUTH789/);
  assert.match(JSON.stringify(logs), /请求失败/);
});

test('日志仅保留最近 1000 条，非法等级不能注入额外字段', () => {
  assert.equal(typeof log.appendLog, 'function'); const batch = fixture();
  for (let index = 0; index < 1005; index++) log.appendLog(batch, { level: 'dangerous', stage: '测试', message: '记录 ' + index, cookie: '不能保存' });
  assert.equal(batch.logs.length, 1000); assert.equal(batch.logs[0].message, '记录 5'); assert.equal(batch.logs.at(-1).message, '记录 1004');
  assert.equal(batch.logs[0].level, 'info'); assert.equal(batch.logs[0].cookie, undefined);
});

test('仅管理页可补充操作失败日志，日志内容仍经过脱敏', async () => {
  const store = createStore(memoryBackend()), batch = fixture(); await store.putBatch(batch);
  const route = createBatchRouter({ store, browser: { runtime: { id: 'abc' } }, runner: {}, scanner: {} });
  const command = { type: 'batch.log', batchId: batch.id, level: 'error', stage: '自动保存', message: '无效链接 PW987' };
  await assert.rejects(route(command, { id: 'abc', url: 'https://forum.test/source' }), /权限/);
  assert.equal((await route(command, { id: 'abc', url: 'chrome-extension://abc/batch/manager.html' })).ok, true);
  const entry = (await store.getBatch(batch.id)).logs.at(-1);
  assert.equal(entry.stage, '自动保存'); assert.match(entry.message, /无效链接/); assert.doesNotMatch(entry.message, /PW987/);
});
