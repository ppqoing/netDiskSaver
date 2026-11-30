import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../batch/store.js';
import { createBatch, addExtraction, editResource } from '../batch/model.js';
import { memoryBackend } from './helpers/batch-fixtures.js';
const mod = await import('../batch/runner.js').catch(() => ({}));

// 等待真实调度器排空，不用源代码字符串推断执行结果。
async function until(check) { for (let i = 0; i < 1000; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('队列未完成'); }
function fixture(count = 1) {
  const store = createStore(memoryBackend());
  const batch = createBatch({ windowId: 7, tabs: Array.from({ length: count }, (_, i) => ({ id: i + 1, url: 'https://fixture.test/' + i })) });
  return { store, batch };
}

test('空闲批次单页立即重扫只更新指定页并保留资源手工数据与未决购买', async () => {
  const { store, batch: initial } = fixture(3);
  const targetId = initial.pages[1].id;
  const batch = addExtraction(initial, targetId, {
    url: initial.pages[1].url,
    links: [{ url: 'https://pan.baidu.com/s/1Existing' }],
    purchaseRequired: true,
  });
  const target = batch.pages.find((page) => page.id === targetId);
  const row = batch.resources[0];
  Object.assign(batch, { status: 'paused', mode: 'purchase' });
  const group = batch.groups.find((item) => item.id === row.groupId);
  Object.assign(group, { edited: true, name: '手工组名', dirPath: '/手工目录', archivePwd: '手工密码' });
  Object.assign(row, { status: 'cloud_saved', recordedAt: '手工记录时间', fileStatus: 'written', error: '已有记录', archivePwd: '保留备注' });
  Object.assign(target, { purchase: { state: 'unknown', message: '待核对' }, error: '购买结果待核对' });
  await store.putBatch(batch);
  const untouched = structuredClone(batch.pages.filter((page) => page.id !== target.id));
  let scans = 0, purchases = 0, writes = 0;
  const runner = mod.createBatchRunner({ store, providers: { baidu: { async saveChunk() { writes++; } } }, scanner: {
    async scanTab(page, { token, restoreDiscarded }) {
      scans++;
      assert.equal(restoreDiscarded, true);
      return { status: 'done', token, tabId: page.tabId, extraction: {
        url: page.url, title: '刷新后的标题', purchaseRequired: true,
        links: [{ url: 'https://pan.baidu.com/s/1New' }],
      } };
    },
    async purchaseTab() { purchases++; },
  } });

  const result = await runner.scanPageNow(batch.id, target.id);
  const after = await store.getBatch(batch.id);
  const saved = after.resources.find((item) => item.key === row.key);
  assert.equal(result.id, batch.id);
  assert.equal(scans, 1);
  assert.equal(purchases, 0);
  assert.equal(writes, 0);
  assert.equal(after.status, 'paused');
  assert.equal(after.mode, 'purchase');
  assert.deepEqual(after.pages.filter((page) => page.id !== target.id), untouched);
  assert.equal(after.pages.find((page) => page.id === target.id).status, 'needs_attention');
  assert.deepEqual(after.pages.find((page) => page.id === target.id).purchase, { state: 'unknown', message: '待核对' });
  assert.equal(saved.status, 'cloud_saved');
  assert.equal(saved.recordedAt, '手工记录时间');
  assert.equal(saved.fileStatus, 'written');
  assert.equal(saved.archivePwd, '保留备注');
  assert.equal(after.groups.find((item) => item.id === row.groupId).dirPath, '/手工目录');
  assert.ok(after.resources.some((item) => item.key !== row.key));
});

test('单页立即重扫复用 token 和标签保护，返回最新批次且不触发其他页调度', async () => {
  const { store, batch } = fixture(2);
  batch.status = 'completed';
  await store.putBatch(batch);
  const events = [];
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, { token, restoreDiscarded, onProtection }) {
      events.push({ pageId: page.id, token, restoreDiscarded });
      await onProtection(false, 21);
      const protectedBatch = await store.getBatch(batch.id);
      assert.equal(protectedBatch.pages.find((item) => item.id === page.id).protected, true);
      return { status: 'done', token, tabId: 22, extraction: { url: page.url, links: [] } };
    },
  } });

  const result = await runner.scanPageNow(batch.id, batch.pages[0].id);
  assert.equal(result.status, 'completed');
  assert.equal(result.pages[0].status, 'done');
  assert.equal(result.pages[0].tabId, 22);
  assert.equal(result.resources.length, 0);
  assert.equal(result.pages[1].status, 'queued');
  assert.equal(events.length, 1);
  assert.equal(events[0].pageId, batch.pages[0].id);
  assert.equal(typeof events[0].token, 'string');
  assert.equal(events[0].restoreDiscarded, true);
  assert.equal(runner.hasInflight(batch.id), false);
});

for (const fails of [false, true]) test('同窗口的一键后台重扫不绑定临时标签，' + (fails ? '失败' : '成功') + '后均归还', async () => {
  const { store, batch } = fixture(2);
  await store.putBatch(batch);
  const [target, other] = batch.pages, events = [];
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, options) {
      events.push(['扫描', page.tabId, options.temporarySource]);
      await options.onProtection(true, page.tabId);
      if (fails) throw new Error('正文不可读');
      return { status: 'done', token: options.token, tabId: page.tabId, extraction: { url: target.url, links: [] } };
    },
  } });
  const saved = await runner.scanPageNow(batch.id, target.id, { resolveSource: async (page, excludedTabIds) => {
    events.push(['排除其他页', excludedTabIds?.has(other.tabId)]);
    return { tab: { id: 55, windowId: page.windowId, url: page.url }, release: async () => { events.push(['归还', 55]); } };
  } });
  assert.deepEqual(events, [['排除其他页', true], ['扫描', 55, true], ['归还', 55]]);
  assert.equal(saved.pages[0].tabId, target.tabId);
  assert.equal(saved.pages[0].status, fails ? 'needs_attention' : 'done');
  assert.equal(saved.pages[1].status, 'queued');
});

test('定向重扫在占锁后解析临时来源并把 hash 地址归一回逻辑页面', async () => {
  const { store, batch } = fixture(2);
  batch.status = 'paused';
  await store.putBatch(batch);
  const source = { id: 91, windowId: 19, url: batch.pages[0].url + '#manual', pendingUrl: '' };
  let resolvedPage, scannedPage, scanOptions;
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, options) {
      scannedPage = { ...page };
      scanOptions = options;
      assert.equal(page.id, batch.pages[0].id);
      await options.onProtection(false, source.id);
      return { status: 'done', token: options.token, tabId: source.id, windowId: source.windowId, url: source.url,
        extraction: { url: source.url, links: [] } };
    },
  } });

  const result = await runner.scanPageNow(batch.id, batch.pages[0].id, {
    resolveSource: async (page) => {
      resolvedPage = structuredClone(page);
      return { tab: source };
    },
  });
  const saved = await store.getBatch(batch.id);
  assert.equal(resolvedPage.status, 'loading');
  assert.equal(typeof resolvedPage.token, 'string');
  assert.equal(scanOptions.manualRescan, true);
  assert.equal(scannedPage.tabId, source.id);
  assert.equal(scannedPage.windowId, source.windowId);
  assert.equal(scannedPage.url, source.url);
  assert.equal(saved.pages[0].status, 'done');
  assert.equal(saved.pages[0].url, batch.pages[0].url);
  assert.equal(saved.pages[0].tabId, batch.pages[0].tabId, '跨窗口临时页不能覆盖逻辑标签');
  assert.equal(saved.pages[0].windowId, batch.pages[0].windowId, '跨窗口临时页不能覆盖逻辑窗口');
  assert.equal(result.pages[0].url, batch.pages[0].url);
});

test('定向重扫拒绝不匹配实际标签的回包，失败后仍可只重试该页', async () => {
  const { store, batch } = fixture(2);
  batch.status = 'paused';
  await store.putBatch(batch);
  const source = { id: 91, windowId: 19, url: batch.pages[0].url + '#manual' };
  let bad = true;
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, { token, manualRescan }) {
      assert.equal(manualRescan, true);
      return { status: 'done', token, tabId: bad ? source.id + 1 : source.id, windowId: source.windowId, url: source.url,
        extraction: { url: source.url, links: [{ url: 'https://pan.baidu.com/s/1retry' }] } };
    },
  } });

  await runner.scanPageNow(batch.id, batch.pages[0].id, { resolveSource: async () => ({ tab: source }) });
  let saved = await store.getBatch(batch.id);
  assert.equal(saved.pages[0].status, 'needs_attention');
  assert.match(saved.pages[0].error, /标签|身份|回包/);
  assert.equal(saved.pages[0].attempts, 1);
  assert.equal(saved.resources.length, 0);
  assert.equal(saved.pages[1].status, 'queued');

  bad = false;
  await runner.scanPageNow(batch.id, batch.pages[0].id, { resolveSource: async () => ({ tab: source }) });
  saved = await store.getBatch(batch.id);
  assert.equal(saved.pages[0].status, 'done');
  assert.equal(saved.pages[0].attempts, 2);
  assert.ok(saved.resources.some((row) => row.url === 'https://pan.baidu.com/s/1retry'));
  assert.equal(saved.pages[1].status, 'queued');
});

test('定向重扫崩溃恢复使用临时标签保护快照，不误还原旧标签', async () => {
  const { store, batch } = fixture();
  batch.status = 'paused';
  await store.putBatch(batch);
  const source = { id: 91, windowId: 19, url: batch.pages[0].url + '#manual' };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, { onProtection }) {
      await onProtection(false, source.id);
      await gate;
      return { status: 'needs_attention', reason: '模拟后台中断' };
    },
  } });
  const pending = first.scanPageNow(batch.id, batch.pages[0].id, { resolveSource: async () => ({ tab: source }) });
  await until(async () => (await store.getBatch(batch.id)).pages[0].protected === true);
  let restored;
  const restarted = mod.createBatchRunner({ store, providers: {}, scanner: {
    async restoreProtection(page) { restored = page; },
  } });
  await restarted.recover({ browserRestart: true });
  assert.equal(restored.tabId, source.id);
  assert.equal(restored.windowId, source.windowId);
  assert.equal(restored.url, source.url);
  assert.equal((await store.getBatch(batch.id)).status, 'paused');
  release();
  await pending;
});

test('单页立即重扫拒绝忙碌批次和同页重复扫描，并阻止启动命令抢占', async () => {
  const { store, batch } = fixture(2);
  batch.status = 'running';
  await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: {} });
  await assert.rejects(runner.scanPageNow(batch.id, batch.pages[0].id), /暂停|忙碌|扫描/);

  await store.updateBatch(batch.id, (value) => { value.status = 'paused'; return value; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const gated = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, { token }) {
      calls++;
      await gate;
      return { status: 'done', token, extraction: { url: page.url, links: [] } };
    },
  } });
  const first = gated.scanPageNow(batch.id, batch.pages[0].id);
  await until(() => calls === 1);
  await assert.rejects(gated.scanPageNow(batch.id, batch.pages[0].id), /暂停|在途|扫描/);
  await assert.rejects(gated.start(batch.id, { mode: 'scan' }), /暂停|在途/);
  release();
  await first;
  assert.equal(calls, 1);
  assert.equal((await store.getBatch(batch.id)).pages[1].status, 'queued');
});

for (const [command, terminal] of [['pause', 'paused'], ['stop', 'stopped']]) test('单页重扫期间手动' + command + '不留下过渡状态或触发其他页调度', async () => {
  const { store, batch } = fixture(2);
  batch.status = 'paused';
  await store.putBatch(batch);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: {
    async scanTab(page, { token }) {
      calls++;
      await gate;
      return { status: 'done', token, extraction: { url: page.url, links: [] } };
    },
  } });
  const pending = runner.scanPageNow(batch.id, batch.pages[0].id);
  await until(() => calls === 1);
  await runner[command](batch.id);
  assert.equal((await store.getBatch(batch.id)).status, terminal);
  release();
  await pending;
  assert.equal((await store.getBatch(batch.id)).status, terminal);
  assert.equal((await store.getBatch(batch.id)).pages[1].status, 'queued');
  assert.equal(calls, 1);
});

test('原批次再次仅扫描会恢复旧编号警告，保留已校准信息、已保存记录及待购买页', async () => {
  const { store, batch: initial } = fixture(4);
  const first = initial.pages[0]; // 已有结果与用户改过的共用目录。
  const batch = addExtraction(initial, first.id, { url: first.url, links: [{ url: 'https://pan.baidu.com/s/1Test' }] });
  const [legacy, typed, pay, uncertain] = batch.pages;
  Object.assign(legacy, { status: 'needs_attention', error: 'No tab with id: 1.' });
  Object.assign(typed, { status: 'needs_attention', scanIssue: 'tab_missing', error: '原窗口无匹配' });
  Object.assign(pay, { status: 'needs_attention', purchaseRequired: true, error: '待购买' });
  Object.assign(uncertain, { status: 'needs_attention', purchase: { state: 'unknown' }, error: 'No tab with id: 4.' });
  Object.assign(batch.groups[0], { edited: true, dirPath: '/已经校准' });
  batch.resources[0].status = 'cloud_saved';
  await store.putBatch(batch);
  const seen = []; // 只记录扫描，任何购买或保存都会因没有对应实现而失败。
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async scanTab(page, { token, onProtection }) {
    seen.push(page.id);
    await onProtection(true, page.tabId + 10);
    const claimed = await store.getBatch(batch.id);
    assert.equal(claimed.pages.find(item => item.id === page.id).tabId, page.tabId + 10);
    return { status: 'done', token, tabId: page.tabId + 20, extraction: { url: page.url, links: [] } };
  } } });
  await runner.start(batch.id, { mode: 'scan' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const after = await store.getBatch(batch.id);
  assert.deepEqual(seen.sort(), [legacy.id, typed.id].sort());
  assert.deepEqual(after.pages.map(page => page.status), ['done', 'done', 'needs_attention', 'needs_attention']);
  assert.equal(after.pages[0].tabId, 21); assert.equal(after.resources[0].sources[0].tabId, 21);
  assert.equal(after.resources[0].status, 'cloud_saved'); assert.equal(after.groups[0].dirPath, '/已经校准');
  assert.equal(after.pages[3].purchase.state, 'unknown');
});

test('新编号已属于同批其他来源时，拒绝认领且不覆盖原始来源', async () => {
  const { store, batch } = fixture(2);
  batch.pages[1].status = 'done';
  await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async scanTab(page, { token, onProtection }) {
    await onProtection(true, 2);
    return { status: 'done', token, tabId: 2, extraction: { url: page.url, links: [] } };
  } } });
  await runner.start(batch.id, { mode: 'scan' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const after = await store.getBatch(batch.id);
  assert.match(after.pages[0].error, /其他|另一/);
  assert.deepEqual(after.pages.map(page => page.tabId), [1, 2]);
});

test('300 页遵守并发 2，重复唤醒不会重复派发', async () => {
  assert.equal(typeof mod.createBatchRunner, 'function');
  const { store, batch } = fixture(300); await store.putBatch(batch);
  let active = 0, peak = 0; const seen = new Set();
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async scanTab(page, { token }) {
    active++; peak = Math.max(peak, active); assert.ok(!seen.has(page.id)); seen.add(page.id);
    await new Promise((r) => setTimeout(r, 1)); active--;
    return { status: 'done', token, extraction: { url: page.url, links: [] } };
  } } });
  await runner.start(batch.id, { mode: 'scan' }); await Promise.all(Array.from({ length: 8 }, () => runner.tick()));
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.equal(seen.size, 300); assert.equal(peak, 2);
});

test('暂停仅排空在途扫描，恢复不重新处理成功页', async () => {
  assert.equal(typeof mod.createBatchRunner, 'function');
  const { store, batch } = fixture(5); await store.putBatch(batch);
  let release; const gate = new Promise((r) => { release = r; }); let calls = 0;
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async scanTab(page, { token }) { calls++; await gate; return { status: 'done', token, extraction: { url: page.url, links: [] } }; } } });
  await runner.start(batch.id, { mode: 'scan' }); await until(() => calls === 2);
  await runner.pause(batch.id); release(); await until(async () => (await store.getBatch(batch.id)).status === 'paused');
  assert.equal(calls, 2); await runner.resume(batch.id);
  await until(async () => (await store.getBatch(batch.id)).status === 'completed'); assert.equal(calls, 5);
});

test('保存前落盘，失联后重建只查询；浏览器重启先暂停', async () => {
  assert.equal(typeof mod.createBatchRunner, 'function');
  const { store, batch: initial } = fixture();
  const batch = addExtraction(initial, initial.pages[0].id, { url: initial.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test' }] });
  await store.putBatch(batch); let writes = 0, queries = 0;
  const provider = { async inspectShare() { return { ok: true, inventoryComplete: true, entries: [{ id: 'a' }], maxChunkSize: 1, size: { bytes: '9', status: 'complete' } }; },
    async saveChunk(parsed, options, checkpoint) {
      writes++; assert.equal((await store.getBatch(batch.id)).resources[0].status, 'saving');
      await checkpoint({ platform: 'baidu', taskId: 'remote', expectedIds: ['a'] }); throw new Error('断线');
    }, async confirmChunk() { queries++; return { status: 'confirmed', confirmedCount: 1 }; } };
  const runner = mod.createBatchRunner({ store, providers: { baidu: provider }, scanner: {} });
  await runner.start(batch.id, { mode: 'auto' });
  await until(async () => (await store.getBatch(batch.id)).resources[0].status === 'pending_confirmation');
  const restarted = mod.createBatchRunner({ store, providers: { baidu: provider }, scanner: {} });
  await restarted.recover({ browserRestart: true }); assert.equal((await store.getBatch(batch.id)).status, 'paused');
  await restarted.resume(batch.id); await until(async () => (await store.getBatch(batch.id)).resources[0].status === 'cloud_saved');
  assert.equal(writes, 1); assert.equal(queries, 1);
});

test('所有来源扫描完成前不提交，后出现的密码冲突不能被校验覆盖', async () => {
  const { store, batch } = fixture(2); await store.putBatch(batch); let writes = 0;
  const runner = mod.createBatchRunner({ store, providers: { baidu: { async inspectShare() { writes++; return { ok: true }; } } },
    scanner: { async scanTab(page, { token }) {
      if (page.tabId === 2) await new Promise((resolve) => setTimeout(resolve, 30));
      return { status: 'done', token, extraction: { url: page.url, links: [{ url: 'https://pan.baidu.com/s/1Test', pwd: page.tabId === 1 ? 'abcd' : 'efgh' }] } };
    } } });
  await runner.start(batch.id, { mode: 'auto' }); await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.equal(writes, 0); assert.equal((await store.getBatch(batch.id)).resources[0].status, 'needs_attention');
});

test('205 项分段保存部分失败不报全部成功，安全重试跳过已确认段', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test' }] });
  await store.putBatch(batch); const writes = []; let fail = true;
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: {
    async inspectShare() { return { ok: true, inventoryComplete: true, maxChunkSize: 1, entries: Array.from({ length: 205 }, (_, i) => ({ id: String(i) })), size: { bytes: '2050', status: 'complete' } }; },
    async saveChunk(parsed, options) { writes.push(options.entryIds[0]); return options.entryIds[0] === '100' && fail ? { status: 'failed', retrySafe: true, message: '明确拒绝' } : { status: 'confirmed', confirmedCount: 1 }; },
  } } });
  await runner.start(batch.id, { mode: 'auto' }); await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.equal((await store.getBatch(batch.id)).resources[0].status, 'failed'); assert.equal(writes.length, 101);
  await store.updateBatch(batch.id, (current) => editResource(current, current.resources[0].id, { archivePwd: '备注变化' }, current.resources[0].version));
  const partial = await store.getBatch(batch.id);
  assert.equal(partial.resources[0].chunks.filter((chunk) => chunk.status === 'confirmed').length, 100);
  assert.throws(() => editResource(partial, partial.resources[0].id, { mode: 'local' }, partial.resources[0].version), /提交|分段/);
  fail = false; await runner.retryFailed(batch.id); await until(async () => (await store.getBatch(batch.id)).resources[0].status === 'cloud_saved');
  assert.equal(writes.length, 206); assert.equal(writes.filter((id) => id === '0').length, 1);
});

test('提交前失败允许修正或安全重试，提交后断线仍待确认', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test' }] });
  await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: {
    async inspectShare() { return { ok: true, inventoryComplete: true, entries: [{ id: 'a' }], maxChunkSize: 1 }; },
    async saveChunk() { throw new Error('提取码错误，未开始转存'); },
  } } });
  await runner.start(batch.id, { mode: 'auto' }); await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const failed = await store.getBatch(batch.id); assert.equal(failed.resources[0].status, 'failed'); assert.equal(failed.resources[0].retrySafe, true);
  assert.doesNotThrow(() => editResource(failed, failed.resources[0].id, { pwd: 'abcd' }, failed.resources[0].version));
});

test('调度读取后发生编辑，旧参数不能进入校验或保存', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test', pwd: 'old1' }] });
  await store.putBatch(batch); const read = store.getBatch; let edited = false; const passwords = [];
  store.getBatch = async (id) => {
    const value = await read(id);
    if (!edited && value.resources[0].status === 'pending_validation') { edited = true; await store.updateBatch(id, (current) => editResource(current, current.resources[0].id, { pwd: 'new1' }, current.resources[0].version)); }
    return value;
  };
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: { async inspectShare(parsed) { passwords.push(parsed.pwd); return { ok: false }; } } } });
  await runner.start(batch.id, { mode: 'auto' }); await until(async () => (await read(batch.id)).status === 'completed');
  assert.deepEqual(passwords, ['new1']);
});

test('一键校验包括本地和已保存链接，不写入也不清空已有分段', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [
    { url: 'https://pan.baidu.com/s/1Local' }, { url: 'https://pan.quark.cn/s/saved' }, { url: 'https://pan.xunlei.com/s/test' },
  ] });
  batch.settings.delaySeconds = 0;
  batch.resources[0].mode = 'local';
  batch.resources[1].status = 'cloud_saved';
  batch.resources[1].chunks = [{ id: 'c1', status: 'confirmed', receipt: { taskId: 'original' } }];
  await store.putBatch(batch);
  let reads = 0;
  const provider = { async inspectShare() { reads++; return { ok: true, inventoryComplete: true, entries: [{ id: 'a' }], maxChunkSize: 1, size: { bytes: '512', status: 'complete' } }; },
    async saveChunk() { assert.fail('校验不应转存'); } };
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: provider, quark: provider } });
  await runner.start(batch.id, { mode: 'validate' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const result = await store.getBatch(batch.id);
  assert.equal(reads, 2);
  assert.deepEqual(result.resources.map((row) => row.validation.status), ['valid', 'valid', 'unsupported']);
  assert.deepEqual(result.resources.map((row) => row.status), ['pending_validation', 'cloud_saved', 'pending_validation']);
  assert.deepEqual(result.resources[1].chunks, [{ id: 'c1', status: 'confirmed', receipt: { taskId: 'original' } }]);
  assert.equal(result.resources[0].size.bytes, '512');
  assert.equal(result.resources[0].fileStatus, 'none');
  await runner.start(batch.id, { mode: 'validate' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.equal(reads, 4, '再次主动校验应重新读取，而不是复用旧结果');
});

test('不同资源等待持久间隔，暂停恢复不能提前处理下一条', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [
    { url: 'https://pan.baidu.com/s/1First' }, { url: 'https://pan.baidu.com/s/1Second' },
  ] });
  for (const row of batch.resources) row.mode = 'local';
  batch.settings.delaySeconds = 5;
  await store.putBatch(batch);
  let time = 10000;
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: {}, now: () => time });
  await runner.start(batch.id);
  await until(async () => (await store.getBatch(batch.id)).resources[0].status === 'local_saved' && !runner.hasInflight(batch.id));
  assert.equal((await store.getBatch(batch.id)).resources[1].status, 'pending_validation');
  await runner.pause(batch.id); time = 14999; await runner.resume(batch.id);
  assert.equal((await store.getBatch(batch.id)).resources[1].status, 'pending_validation');
  time = 15000; await runner.tick();
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.ok((await store.getBatch(batch.id)).resources.every((row) => row.status === 'local_saved'));
});

test('密码冲突不发校验请求，读取失败只标记校验失败', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [
    { url: 'https://pan.baidu.com/s/1Conflict' }, { url: 'https://pan.baidu.com/s/1Offline' },
  ] });
  batch.settings.delaySeconds = 0; batch.resources[0].passwordCandidates = ['aaaa', 'bbbb'];
  await store.putBatch(batch);
  let reads = 0;
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: { async inspectShare() { reads++; throw new Error('请先登录'); } } } });
  await runner.start(batch.id, { mode: 'validate' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const result = await store.getBatch(batch.id);
  assert.equal(reads, 1);
  assert.deepEqual(result.resources.map((row) => row.validation.status), ['conflict', 'login_required']);
  assert.match(result.resources[1].validation.message, /登录/);
  assert.equal(result.resources[1].status, 'pending_validation');
});

test('购买已提交时后台重建只标记待核对，继续也不再次购买', async () => {
  const { store, batch } = fixture();
  batch.mode = 'purchase'; batch.status = 'running';
  batch.pages[0].status = 'purchasing'; batch.pages[0].purchaseRequired = true;
  batch.pages[0].purchase = { token: 'saved-before-click', state: 'submitted' };
  await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async purchaseTab() { assert.fail('不明购买不得再次提交'); } } });
  await runner.recover();
  const recovered = await store.getBatch(batch.id);
  assert.equal(recovered.pages[0].purchase.state, 'unknown');
  assert.equal(recovered.status, 'running');
  await runner.tick();
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.match((await store.getBatch(batch.id)).pages[0].error, /核对|重复/);
});

test('已收到解锁回报但重新提取失败：保留成功回报并标记需补扫，不重购', async () => {
  const {store, batch} = fixture();
  Object.assign(batch.pages[0], {status:'needs_attention', purchaseRequired:true});
  await store.putBatch(batch);
  let count = 0; // 模拟原帖已报解锁，浏览器在再次读取正文时失联。
  const runner = mod.createBatchRunner({store, providers:{}, scanner:{async purchaseTab(page, {token}) {
    count++; await store.updateBatch(batch.id, value => {
      Object.assign(value.pages[0].purchase, {state:'done', submittedAt:'已确认'}); return value;
    });
    return {status:'needs_attention', token, reason:'读取正文超时'};
  }}});
  await runner.start(batch.id, {mode:'purchase'});
  await until(async () => ['paused','completed'].includes((await store.getBatch(batch.id)).status));
  const first = (await store.getBatch(batch.id)).pages[0];
  assert.equal(first.purchase.state, 'done'); assert.equal(first.scanIssue, 'purchase_extract_failed');
  assert.match(first.error, /读取正文超时/);
  await runner.start(batch.id, {mode:'purchase'}); await runner.tick();
  assert.equal(count, 1);
});

test('购买多阶段扫描不能覆盖最初的标签内存保护设置', async () => {
  const { store, batch } = fixture();
  batch.pages[0].status = 'needs_attention'; batch.pages[0].purchaseRequired = true;
  await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async purchaseTab(page, { onProtection, token }) {
    await onProtection(true); // 首次借用时允许自动丢弃。
    await onProtection(false); // 购买后的二次提取看到的是插件临时设置，不能作为原值。
    return { status: 'done', token, extraction: { url: page.url, links: [], purchaseRequired: false } };
  } } });
  await runner.start(batch.id, { mode: 'purchase' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.equal((await store.getBatch(batch.id)).pages[0].originalAutoDiscardable, true);
});

test('已证明购买前未派发：本轮结束不自重试，重新明确购买才恢复原组并持久化新编号', async () => {
  const { store, batch: initial } = fixture();
  const first = initial.pages[0]; // 该组已有用户校准的目录以及保存成功的分享记录。
  const batch = addExtraction(initial, first.id, { url: first.url, purchaseRequired: true, links: [{ url: 'https://pan.baidu.com/s/1Saved' }] });
  Object.assign(batch.groups[0], { edited: true, dirPath: '/保留目录' }); batch.resources[0].status = 'cloud_saved';
  await store.putBatch(batch);
  let attempts = 0; // 首次只读查找失败；下一次明确操作时出现匹配标签。
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async purchaseTab(page, { token, onProtection }) {
    if (++attempts === 1) return { token, status: 'needs_attention', purchaseNotSent: true, reason: '原窗口未找到唯一同址标签' };
    await onProtection(true, 12);
    const pinned = await store.getBatch(batch.id);
    assert.equal(pinned.pages[0].tabId, 12); assert.equal(pinned.resources[0].sources[0].tabId, 12);
    return { status: 'done', token, tabId: 14, extraction: { url: page.url, purchaseRequired: false } };
  } } });
  await runner.start(batch.id, { mode: 'purchase' });
  await until(async () => ['paused', 'completed'].includes((await store.getBatch(batch.id)).status));
  await runner.tick();
  const stopped = await store.getBatch(batch.id);
  assert.equal(stopped.status, 'completed');
  assert.match(stopped.pages[0].error, /未发送|未发起/); assert.equal(attempts, 1);
  assert.equal(stopped.logs.findLast(entry => entry.pageId === first.id && /未发送/.test(entry.message))?.stage, '购买');
  await runner.start(batch.id, { mode: 'purchase' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const after = await store.getBatch(batch.id);
  assert.equal(attempts, 2); assert.equal(after.pages[0].id, first.id); assert.equal(after.pages[0].status, 'done');
  assert.equal(after.pages[0].tabId, 14); assert.equal(after.resources[0].sources[0].tabId, 14);
  assert.equal(after.resources[0].status, 'cloud_saved'); assert.equal(after.groups[0].dirPath, '/保留目录');
});

test('购买前不能占用其他来源的标签；旧版结果不明的组也不能凭相同错误再买', async () => {
  const { store, batch } = fixture(2);
  for (const page of batch.pages) Object.assign(page, { status: 'needs_attention', purchaseRequired: true });
  Object.assign(batch.pages[1], { error: 'No tab with id: 2.', purchase: { state: 'unknown', token: '旧购买' } });
  await store.putBatch(batch);
  const attempts = [], sent = [];
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async purchaseTab(page, { onProtection, token }) {
    attempts.push(page.id);
    try { await onProtection(true, 2); } catch (error) { return { token, status: 'needs_attention', purchaseNotSent: true, reason: error.message }; }
    sent.push(page.id); return { status: 'done', token, extraction: { url: page.url, purchaseRequired: false } };
  } } });
  await runner.start(batch.id, { mode: 'purchase' });
  await until(async () => ['completed', 'paused'].includes((await store.getBatch(batch.id)).status));
  const after = await store.getBatch(batch.id);
  assert.deepEqual(sent, []); assert.deepEqual(attempts, [batch.pages[0].id]);
  assert.equal(after.pages[0].tabId, 1); assert.equal(after.pages[1].purchase.state, 'unknown');
});

test('结果不明的购买只警告本组，下一组按间隔继续；再次执行不重复提交', async () => {
  const { store, batch } = fixture(2);
  batch.settings.delaySeconds = 1;
  for (const page of batch.pages) Object.assign(page, { status: 'needs_attention', purchaseRequired: true });
  await store.putBatch(batch);
  let clock = 1000; const attempts = []; // 可控时钟验证警告之后仍遵守资源间隔。
  const runner = mod.createBatchRunner({ store, providers: {}, now: () => clock, scanner: { async purchaseTab(page, { token }) {
    attempts.push(page.id);
    if (page.id === batch.pages[1].id) return { status: 'done', token, extraction: { url: page.url, purchaseRequired: false } };
    await store.updateBatch(batch.id, value => {
      Object.assign(value.pages[0].purchase, { state: 'submitted', submittedAt: '2026-01-01T00:00:00.000Z' });
      return value;
    });
    return { status: 'needs_attention', token, purchaseNotSent: true, reason: '标签已改变' };
  } } });
  await runner.start(batch.id, { mode: 'purchase' });
  await until(async () => (await store.getBatch(batch.id)).pages[0].purchase?.state === 'unknown' && !runner.hasInflight(batch.id));
  await runner.tick();
  assert.equal((await store.getBatch(batch.id)).status, 'waiting');
  assert.deepEqual(attempts, [batch.pages[0].id]);
  clock += 1000; await runner.tick();
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  await runner.start(batch.id, { mode: 'purchase' });
  await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const after = await store.getBatch(batch.id);
  assert.deepEqual(attempts, batch.pages.map(page => page.id));
  assert.equal(after.pages[0].purchase.state, 'unknown'); assert.ok(after.pages[0].purchase.submittedAt);
  assert.equal(after.pages[1].purchase.state, 'done'); assert.match(after.pages[0].error, /标签已改变/);
});

for (const [command, terminal] of [['stop', 'stopped'], ['pause', 'paused']]) test('在途购买警告不覆盖手动' + terminal, async () => {
  const { store, batch } = fixture(2);
  for (const page of batch.pages) Object.assign(page, {status: 'needs_attention', purchaseRequired: true});
  await store.putBatch(batch);
  let release; const sent = []; // 挂起第一组，确保手动命令在警告回报前到达。
  const runner = mod.createBatchRunner({store, providers: {}, scanner: {async purchaseTab(page, {token}) {
    sent.push(page.id); await new Promise(resolve => { release = resolve; });
    return {status: 'needs_attention', token, reason: '购买结果待确认'};
  }}});
  await runner.start(batch.id, {mode: 'purchase'}); await until(() => !!release);
  await runner[command](batch.id); release();
  await until(async () => ['stopped','paused','completed'].includes((await store.getBatch(batch.id)).status));
  assert.equal((await store.getBatch(batch.id)).status, terminal);
  assert.deepEqual(sent, [batch.pages[0].id]);
});

for (const mode of ['validate', 'auto']) test(mode + ' 校验保留网盘真实名称和项目数，不覆盖网页共用名称及目录', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, title: '来源网页名称', links: [{ url: 'https://pan.baidu.com/s/1Name' }] });
  batch.settings.delaySeconds = 0; await store.putBatch(batch);
  const originalPath = batch.resources[0].dirPath; // 网盘实际名称仅用于展示，不能改变已选择的目录。
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: {
    async inspectShare() { return { ok: true, title: '旅行相册', inventoryComplete: true, entries: [{ id: 'a', name: '旅行相册', kind: 'folder' }, { id: 'b', name: '说明.txt', kind: 'file' }], maxChunkSize: 2, size: { bytes: '512', status: 'complete' } }; },
    async saveChunk() { assert.equal(mode, 'auto'); return { status: 'confirmed', confirmedCount: 2 }; },
  } } });
  await runner.start(batch.id, { mode }); await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const row = (await store.getBatch(batch.id)).resources[0];
  assert.equal(row.resourceName, '旅行相册（共 2 项）');
  assert.equal(row.name, '来源网页名称'); assert.equal(row.dirPath, originalPath);
});

test('重新校验失败清空旧网盘名称，不能把上次结果冒充本次名称', async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Name' }] });
  batch.resources[0].resourceName = '上次查询的名称'; await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: { async inspectShare() { throw new Error('请先登录'); } } } });
  await runner.start(batch.id, { mode: 'validate' }); await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  const row = (await store.getBatch(batch.id)).resources[0];
  assert.equal(row.resourceName, ''); assert.equal(row.validation.status, 'login_required');
});

// 覆盖无标题、部分清单与缺少名称：只使用本次网盘信息，不借用网页标题。
for (const sample of [
  { label: '单项直接使用清单名称', entries: [{ name: '资料.zip' }], complete: true, expected: '资料.zip' },
  { label: '部分清单只显示已读取数量', entries: [{ name: '相册' }, { name: '说明.txt' }], complete: false, expected: '相册（已读取 2 项）' },
  { label: '缺少名称不使用网页标题', entries: [{}], complete: true, expected: '' },
]) test(sample.label, async () => {
  const { store, batch: source } = fixture();
  const batch = addExtraction(source, source.pages[0].id, { url: source.pages[0].url, title: '不能冒用的网页标题', links: [{ url: 'https://pan.baidu.com/s/1Name' }] });
  await store.putBatch(batch);
  const runner = mod.createBatchRunner({ store, scanner: {}, providers: { baidu: {
    async inspectShare() { return { ok: sample.complete, inventoryComplete: sample.complete, entries: sample.entries }; },
  } } });
  await runner.start(batch.id, { mode: 'validate' }); await until(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.equal((await store.getBatch(batch.id)).resources[0].resourceName, sample.expected);
});

test('标签操作没有回音：整组到期后自动放行下一组，不接受迟到的保护或提取结果', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 });
  const { store, batch } = fixture(2);
  batch.settings.delaySeconds = 0;
  for (const page of batch.pages) Object.assign(page, { status: 'needs_attention', purchaseRequired: true });
  await store.putBatch(batch);
  const attempts = []; // 第一组永远不返回，模拟浏览器没有兑现扫描/清理调用。
  let late, oldProtection;
  const runner = mod.createBatchRunner({ store, providers: {}, scanner: { async purchaseTab(page, { token, onProtection }) {
    attempts.push(page.tabId);
    if (page.tabId === 1) {
      await onProtection(true, page.tabId);
      oldProtection = onProtection;
      await new Promise(resolve => { late = resolve; });
    }
    return { status: 'done', token, extraction: { url: page.url, purchaseRequired: false, links: [] } };
  } } });
  await runner.start(batch.id, { mode: 'purchase' });
  await new Promise(setImmediate);
  assert.equal(typeof late, 'function');
  t.mock.timers.tick(100000);
  await new Promise(setImmediate);
  const after = await store.getBatch(batch.id);
  assert.deepEqual(after.pages.map(page => page.purchase?.state), ['unknown', 'done']);
  assert.equal(after.status, 'completed');
  assert.match(after.pages[0].error, /超时|时限/);
  await assert.rejects(oldProtection(true, 1));
  late(); await new Promise(setImmediate);
  await runner.start(batch.id, { mode: 'purchase' }); await new Promise(setImmediate);
  assert.equal((await store.getBatch(batch.id)).pages[0].purchase.state, 'unknown');
  assert.deepEqual(attempts, [1, 2]);
});
