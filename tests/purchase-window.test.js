import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRouter } from '../batch/router.js';
import { createBatchRunner } from '../batch/runner.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 真实工作台路由与调度，只替换浏览器快照和最终外部操作；其余窗口不会被查询。
async function setup(windowPatch = {}) {
  const store = createStore(memoryBackend()), sent = [], queries = [];
  const urls = ['5', '6', '7', '8'].map(tid => 'https://forum.test/thread-' + tid + '-1-1.html');
  const batch = createBatch({ windowId: 7, settings: {delaySeconds: 0}, tabs: urls.map((url, i) => ({id: i + 1, url})) });
  for (const page of batch.pages) Object.assign(page, {status: 'needs_attention', purchaseRequired: true});
  batch.pages[3].purchase = {state: 'unknown', submittedAt: '已记录'}; // 旧未决交易不允许重新分配。
  await store.putBatch(batch);
  const tabs = [0, 1, 1, 3].map((index, i) => ({id: 90 + i, windowId: 9, url: urls[index], discarded: true}));
  tabs.push({id: 95, windowId: 9, url: urls[2], pendingUrl: urls[2] + '#other'});
  const browser = { runtime: {id: 'abc'}, windows: { async get(id, opts) {
    queries.push(id); assert.equal(opts.populate, true); return {id, tabs, type: 'normal', incognito: false, ...windowPatch};
  } } };
  const scanner = { async purchaseTab(page, {token}) {
    sent.push([page.id, page.windowId, page.tabId]);
    return {status: 'done', token, tabId: page.tabId, extraction: {url: page.url, links: [], purchaseRequired: false}};
  } };
  const runner = createBatchRunner({store, scanner, providers: {}});
  const route = createBatchRouter({store, scanner, runner, browser});
  const sender = {id: 'abc', url: 'chrome-extension://abc/batch/manager.html', frameId: 0, tab: {incognito: false}};
  const buy = (extra = {}) => route({type: 'batch.command', command: 'start', mode: 'purchase', confirmPurchase: true,
    batchId: batch.id, selectedWindowId: 9, ...extra}, sender);
  return {store, batch, tabs, buy, sent, queries};
}

test('确认购买仅绑定选定窗口的唯一同址来源；无匹配或重号不妨碍其他组，旧未决不动', async () => {
  const {store, batch, buy, sent, queries} = await setup();
  await buy();
  let after; // 等待调度结束，检查实际派发目标，而非只检查预检表。
  for (let i = 0; i < 200; i++) {
    after = await store.getBatch(batch.id);
    if (['paused','completed'].includes(after.status)) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(sent, [[batch.pages[0].id, 9, 90]]);
  assert.deepEqual(queries, [9]); assert.equal(after.status, 'completed');
  assert.match(after.pages[1].error, /多个|重复/); assert.match(after.pages[2].error, /未找到|没有/);
  assert.deepEqual(after.pages[3].purchase, batch.pages[3].purchase);
  assert.equal(after.pages[3].windowId, 7); assert.equal(after.sourceWindowId, 7);
});

test('没有积分确认、窗口号不合法、私密窗口或弹出窗口时，不派发购买', async () => {
  for (const [patch, args] of [[{}, {confirmPurchase: false}], [{}, {selectedWindowId: -2}], [{incognito: true}, {}], [{type: 'popup'}, {}]]) {
    const {buy, sent, store, batch} = await setup(patch);
    await assert.rejects(buy(args), /积分|窗口/);
    assert.deepEqual(sent, []); assert.equal((await store.getBatch(batch.id)).status, 'draft');
  }
});

test('再次确认后重新检查之前未匹配的组；已完成和旧未决的组都不再购买', async () => {
  const {store, batch, tabs, buy, sent} = await setup();
  const waitFinished = async () => { // 等全部可处理组跑完，而不是只等命令响应。
    for (let i = 0; i < 200; i++) {
      if ((await store.getBatch(batch.id)).status === 'completed') return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('存在未匹配组时也应结束本轮');
  };
  await buy(); await waitFinished();
  tabs.splice(2, 1); // 只保留第 2 组唯一标签；第 3 组仍无匹配。
  await buy({command: 'resume', mode: undefined}); await waitFinished();
  assert.deepEqual(sent, [[batch.pages[0].id, 9, 90], [batch.pages[1].id, 9, 91]]);
  assert.deepEqual((await store.getBatch(batch.id)).pages[3].purchase, batch.pages[3].purchase);
});
