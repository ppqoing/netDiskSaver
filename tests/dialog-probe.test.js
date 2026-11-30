import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch } from '../batch/model.js';
import { createBatchRouter } from '../batch/router.js';
import { createStore } from '../batch/store.js';
import { memoryBackend } from './helpers/batch-fixtures.js';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const url = 'https://forum.test/thread-101-1-1.html'; // 离线标签清单，不向此地址发请求。
const manager = { id: 'abc', url: 'chrome-extension://abc/batch/manager.html', frameId: 0 };

// 使用真实批次存储和路由，只替代浏览器标签通信；未声明的浏览器操作会自然报错。
async function fixture({ tabs, state = 'failed', busy = false, changeDocument = false, originalError, selectedWindow = {}, onGet, onWake, noReceiver = false }) {
  const store = createStore(memoryBackend()), sent = [], updates = [], listeners = new Set(); // 记录真实路由向浏览器发出的操作。
  const batch = createBatch({ windowId: 7, tabs: [{ id: 11, url, title: '选定原帖' }] });
  batch.status = busy ? 'running' : 'paused';
  const page = batch.pages[0]; page.status = 'needs_attention'; page.error = '原有错误'; page.purchase = { state, message: '原有明细' };
  await store.putBatch(batch);
  const browser = { runtime: { id: 'abc' }, windows: {
    // 真实浏览器的定向窗口快照，不允许用全局查找代替用户所选窗口。
    get: async id => ({ id, type: 'normal', incognito: false, tabs: tabs.filter(tab => tab.windowId === id), ...selectedWindow }),
  }, tabs: {
    query: async ({ windowId, active }) => {
      if (windowId === 7 && originalError) throw new Error(originalError);
      return tabs.filter(tab => tab.windowId === windowId && (!active || tab.active)).map(tab => ({ ...tab }));
    },
    get: async id => {
      const tab = tabs.find(item => item.id === id);
      if (!tab) throw new Error('No tab with id: ' + id);
      return onGet ? onGet(tab) : tab;
    },
    onActivated: { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener) },
    update: async (id, patch) => {
      const tab = tabs.find(item => item.id === id); updates.push({ id, ...patch });
      assert.deepEqual(patch, { active: true }, '诊断只能激活已有标签，不导航、刷新或关闭页面');
      for (const item of tabs) if (item.windowId === tab.windowId) item.active = item.id === id;
      for (const listener of listeners) listener({ tabId: id, windowId: tab.windowId });
      if (tab.discarded || tab.frozen || tab.status === 'unloaded') {
        if (onWake) await onWake(tab);
        else Object.assign(tab, { discarded: false, frozen: false, status: 'complete' });
      }
      return { ...tab };
    },
    sendMessage: async (id, msg, target) => {
      sent.push({ id, ...msg, target });
      if (noReceiver) throw new Error('Could not establish connection. Receiving end does not exist.');
      if (msg.type === 'batch.ping') return { ok: true, url, instanceId: 'doc', probeVersion: 1 };
      assert.equal(msg.type, 'page.probeDialog'); assert.deepEqual(target, { frameId: 0 });
      return { ok: true, instanceId: changeDocument ? 'other' : 'doc', url, report: { ready: true, text: '表单就绪；未提交' } };
    },
  } };
  const route = createBatchRouter({ browser, runner: { hasInflight: () => false, async start() {} }, store, scanner: {} });
  return { sent, updates, listeners, page, batch, store, route, request: { type: 'batch.probeDialog', batchId: batch.id, pageId: page.id } };
}
const live = id => ({ id, url, windowId: 7, status: 'complete' }); // 工作区内已加载、可握手的原帖。

for (const sleeping of [{ discarded: true }, { frozen: true }, { status: 'unloaded' }]) {
  test('诊断自动唤醒 ' + Object.keys(sleeping)[0] + ' 原标签后只检查弹窗并归还活动页', async () => {
    const source = { ...live(11), ...sleeping, active: false };
    const previous = { ...live(20), url: 'chrome-extension://abc/batch/manager.html', active: true };
    const env = await fixture({ tabs: [source, previous] });
    const result = await env.route(env.request, manager);
    assert.equal(result.report.ready, true);
    assert.deepEqual(env.updates, [{ id: 11, active: true }, { id: 20, active: true }]);
    assert.deepEqual(env.sent.map(message => message.type), ['batch.ping', 'page.probeDialog']);
    assert.equal(env.sent[1].observeOnly, false);
    assert.equal(previous.active, true); assert.equal(env.listeners.size, 0);
    const saved = (await env.store.getBatch(env.batch.id)).pages[0];
    assert.equal(saved.status, 'needs_attention'); assert.deepEqual(saved.purchase, env.page.purchase);
  });
}

test('休眠的未决购买也可唤醒检查，但不能再次打开入口', async () => {
  const env = await fixture({ state: 'unknown', tabs: [
    { ...live(31), windowId: 9, discarded: true },
    { ...live(20), windowId: 9, url: 'about:blank', active: true },
  ] });
  const result = await env.route({ ...env.request, selectedWindowId: 9 }, manager);
  assert.equal(result.report.ready, true);
  assert.equal(env.sent.at(-1).observeOnly, true);
  assert.deepEqual(env.updates.map(item => item.id), [31, 20]);
  const saved = (await env.store.getBatch(env.batch.id)).pages[0];
  assert.deepEqual([saved.windowId, saved.tabId, saved.purchase], [7, 11, env.page.purchase]);
});

test('唤醒时同址导航尚未结束，等待稳定后才发送检测', async () => {
  let loadingReads = 0; // 激活返回后浏览器仍可能暂时报告原网址正在导航。
  const env = await fixture({ tabs: [{ ...live(11), discarded: true }, { ...live(20), url: 'about:blank', active: true }],
    onWake(tab) { Object.assign(tab, { discarded: false, status: 'loading', pendingUrl: url }); },
    onGet(tab) {
      if (tab.id === 11 && !tab.discarded && ++loadingReads === 2) { tab.status = 'complete'; delete tab.pendingUrl; }
      return { ...tab };
    } });
  assert.equal((await env.route(env.request, manager)).report.ready, true);
  assert.ok(loadingReads >= 2); assert.equal(env.sent.at(-1).type, 'page.probeDialog');
});

test('唤醒后标签换号仅按原窗口完整网址找回，不修改原批次绑定', async () => {
  const env = await fixture({ tabs: [{ ...live(11), discarded: true }, { ...live(20), url: 'about:blank', active: true }],
    onWake(tab) { Object.assign(tab, { id: 32, discarded: false, status: 'complete' }); } });
  assert.equal((await env.route(env.request, manager)).report.ready, true);
  assert.deepEqual(env.sent.map(message => message.id), [32, 32]);
  assert.equal((await env.store.getBatch(env.batch.id)).pages[0].tabId, 11);
  assert.equal(env.listeners.size, 0);
});

test('唤醒期间原标签换网址时停止检测，不把入口发给新页面', async () => {
  const env = await fixture({ tabs: [{ ...live(11), discarded: true }, { ...live(20), url: 'about:blank', active: true }],
    onWake(tab) { Object.assign(tab, { discarded: false, status: 'complete', url: url + '?changed' }); } });
  await assert.rejects(env.route(env.request, manager), /改变|变化|换页|移动/);
  assert.deepEqual(env.sent, []);
  assert.equal(env.listeners.size, 0);
  assert.equal((await env.store.getBatch(env.batch.id)).pages[0].dialogProbe, undefined);
});

test('唤醒一直未完成时有限退出、归还活动页，不打开购买入口', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const env = await fixture({ tabs: [{ ...live(11), discarded: true }, { ...live(20), url: 'about:blank', active: true }],
    onWake() { /* 模拟浏览器接受激活，但页面始终未恢复。 */ } });
  const rejected = assert.rejects(env.route(env.request, manager), /唤醒或加载超时/);
  await new Promise(setImmediate); t.mock.timers.tick(30001); await rejected;
  assert.deepEqual(env.sent, []); assert.equal(env.listeners.size, 0);
  assert.deepEqual(env.updates.map(item => item.id), [11, 20]);
});

test('唤醒后脚本无响应仍归还活动页，不重新派发诊断', async () => {
  const env = await fixture({ noReceiver: true, tabs: [{ ...live(11), discarded: true }, { ...live(20), url: 'about:blank', active: true }] });
  await assert.rejects(env.route(env.request, manager), /没有响应新版诊断脚本/);
  assert.deepEqual(env.sent.map(item => item.type), ['batch.ping']);
  assert.deepEqual(env.updates.map(item => item.id), [11, 20]); assert.equal(env.listeners.size, 0);
});

test('诊断只给原窗口唯一匹配的主文档；未决购买只观察，报告独立导出且不改变交易', async () => {
  const env = await fixture({ tabs: [live(31), { ...live(11), windowId: 9 }], state: 'unknown' });
  await env.route(env.request, manager);
  assert.deepEqual(env.sent.map(s => [s.id, s.type]), [[31, 'batch.ping'], [31, 'page.probeDialog']]);
  assert.equal(env.sent[1].observeOnly, true); assert.equal(env.sent[1].instanceId, 'doc');
  const report = (await env.route({ type: 'batch.export', batchId: env.batch.id }, manager)).report.pages[0];
  assert.equal(report.dialogProbe.ready, true); assert.equal(report.error, '原有错误'); assert.deepEqual(report.purchase, env.page.purchase);
  const stored = await env.store.getBatch(env.batch.id);
  assert.equal(stored.status, 'paused'); assert.equal(stored.logs.filter(x => x.stage === '弹窗检测' && x.pageId === env.page.id).length, 1);
});

test('未授权、在途批次、重号、导航中的标签均不得打开诊断入口', async () => {
  for (const [tabs, busy, sender, why] of [
    [[live(11)], false, { id: 'abc', url }, /权限/], [[live(11)], true, manager, /暂停/],
    [[live(31), live(32)], false, manager, /多个/],
    [[{...live(11), pendingUrl: url + '?other'}], false, manager, /原帖|原标签/],
  ]) {
    const env = await fixture({ tabs, busy });
    await assert.rejects(env.route(env.request, sender), why);
    assert.equal(env.sent.length, 0);
  }
});

test('原窗口变更时只在选定窗口临时定位，未决交易仍只观察且不重绑旧批次', async () => {
  for (const originalError of [undefined, 'No window with id: 7.']) {
    const env = await fixture({ originalError, state: 'unknown', tabs: [
      { ...live(41), windowId: 10 }, { ...live(31), windowId: 9 }, { ...live(32), windowId: 9, url: url + '#reply' },
    ] });
    await env.route({ ...env.request, selectedWindowId: 9 }, manager);
    assert.deepEqual(env.sent.map(s => [s.id, s.type]), [[31, 'batch.ping'], [31, 'page.probeDialog']]);
    assert.equal(env.sent[1].observeOnly, true);
    const saved = await env.store.getBatch(env.batch.id), page = saved.pages[0];
    assert.deepEqual([saved.sourceWindowId, page.windowId, page.tabId], [7, 7, 11]);
    assert.deepEqual([saved.status, page.status, page.error, page.purchase], ['paused', 'needs_attention', '原有错误', env.page.purchase]);
    assert.match(page.dialogProbe.text, /选定窗口 9/);
    assert.ok(saved.logs.some(entry => entry.pageId === page.id && entry.message.includes('选定窗口 9')));
  }
});

test('原窗口仍有匹配时优先使用它，不受工作台选中其他窗口影响', async () => {
  const env = await fixture({ tabs: [live(11), { ...live(31), windowId: 9 }] });
  await env.route({ ...env.request, selectedWindowId: 9 }, manager);
  assert.deepEqual(env.sent.map(item => item.id), [11, 11]);
});

test('临时定位成功但旧页面脚本未响应时，说清已经找到哪个窗口且不再派发', async () => {
  const env = await fixture({ tabs: [{ ...live(31), windowId: 9 }], noReceiver: true });
  await assert.rejects(env.route({ ...env.request, selectedWindowId: 9 }, manager), /选定窗口 9.*没有响应新版诊断脚本/);
  assert.deepEqual(env.sent.map(s => s.type), ['batch.ping']);
});

test('选定窗口重号、私密、非普通或网址不完全相同均不发起诊断，也不借用旁窗', async () => {
  const target = { ...live(11), windowId: 9 }; // 刻意复用旧标签编号，不能据此跳过唯一性检查。
  for (const [selectedWindowId, tabs, selectedWindow, reason] of [
    [9, [target, { ...target, id: 32 }], {}, /选定窗口.*多个/],
    [9, [{ ...target, pendingUrl: url + '?new' }, { ...target, id: 32, url: url + '#reply' }], {}, /选定窗口.*未找到/],
    [9, [target], { incognito: true }, /窗口/],
    [9, [target], { type: 'popup' }, /窗口/],
    [undefined, [target], {}, /原窗口/], [-2, [target], {}, /窗口/],
  ]) {
    const env = await fixture({ tabs: [...tabs, { ...live(41), windowId: 10 }], selectedWindow });
    await assert.rejects(env.route({ ...env.request, selectedWindowId }, manager), reason);
    assert.deepEqual(env.sent, []);
  }
});

test('原窗口读取出错不另寻标签；临时定位后移窗或换页也不重试', async () => {
  const tab = { ...live(31), windowId: 9 };
  const denied = await fixture({ tabs: [tab], originalError: 'Permission denied' });
  await assert.rejects(denied.route({ ...denied.request, selectedWindowId: 9 }, manager), /Permission denied/);
  assert.deepEqual(denied.sent, []);
  for (const when of [1, 2]) {
    let reads = 0; // 分别模拟握手后及报告返回时标签已不在原位。
    const env = await fixture({ tabs: [tab], onGet: current => ++reads !== when ? current :
      when === 1 ? { ...current, windowId: 10 } : { ...current, pendingUrl: url + '#moved' } });
    await assert.rejects(env.route({ ...env.request, selectedWindowId: 9 }, manager), /移动|变化|换页/);
    assert.equal(env.sent.length, when);
    assert.equal((await env.store.getBatch(env.batch.id)).pages[0].dialogProbe, undefined);
  }
});

test('检测回包来自已替换的文档时丢弃，原批次不留下伪结果', async () => {
  const env = await fixture({ tabs: [live(11)], changeDocument: true });
  await assert.rejects(env.route(env.request, manager), /文档|页面/);
  assert.equal((await env.store.getBatch(env.batch.id)).pages[0].dialogProbe, undefined);
});

test('诊断不能清理或消费现有的购买恢复记录，也不能借状态不明再开入口', async () => {
  let clears = 0, queries = 0; // 损坏的旧事务标记也留给原购买流程处理。
  const doc = { querySelector: () => null, querySelectorAll(sel) { if (sel === 'a.jnpar-buybtn') queries++; return []; },
    hidden: false, removeEventListener() {} };
  const ctx = { document: doc, window: { removeEventListener() {} }, location: new URL(url), URL, performance,
    sessionStorage: { getItem: () => '{损坏记录', removeItem: () => clears++ }, clearInterval };
  for (const name of ['purchase', 'dialog-probe']) runInNewContext(await readFile(new URL('../lib/' + name + '.js', import.meta.url), 'utf8'), ctx);
  const report = await ctx.NSPurchase.diagnose({ observeOnly: false });
  assert.equal(clears, 0); assert.equal(queries, 0); assert.equal(report.ready, false); assert.match(report.text, /已有弹窗/);
});

test('一个可见但始终缺表单的已有弹窗：到时报告缺失阶段，只观察且释放监听', async () => {
  let now = 0, tick, cleared = 0, disconnected = 0;
  const listeners = new Map(), box = { querySelector: () => null };
  const node = { documentElement: {}, hidden: true, querySelector: () => box, querySelectorAll: () => [box],
    addEventListener(k, f) { listeners.set(k, f); }, removeEventListener(k) { listeners.delete(k); } };
  const ctx = { performance: { now: () => now }, location: new URL(url), document: node, window: node,
    MutationObserver: class { observe() {} disconnect() { disconnected++; } }, setInterval(f) { tick=f; return 4; }, clearInterval(id) { if (id === 4) cleared++; } };
  runInNewContext(await readFile(new URL('../lib/dialog-probe.js', import.meta.url), 'utf8'), ctx);
  const result = ctx.NSDialogProbe.run({ selector: '#fwin_content_jnpar_pay_win1', tid: '101', isVisible: Boolean,
    buyButtons: () => assert.fail('已有弹窗不可再开'), matchesConfirmation: () => assert.fail('缺少表单不可确认') });
  now = 46000; tick();
  const report = await result; assert.equal(report.ready, false);
  assert.match(report.text, /未见指定表单/); assert.match(report.text, /表单 未见/); assert.match(report.text, /后台/);
  assert.equal(listeners.size, 0); assert.equal(cleared, 1); assert.equal(disconnected, 1);
});

test('批次启动正在读取状态时到达的诊断不得发往原帖，启动完成后释放互斥', async () => {
  const env = await fixture({ tabs: [live(11)] });
  let release, reading, first = true;
  const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { reading = resolve; });
  const getBatch = env.store.getBatch;
  env.store.getBatch = async id => {
    if (first) { first = false; reading(); await gate; }
    return getBatch(id);
  };
  const starting = env.route({ type: 'batch.command', batchId: env.batch.id, command: 'start', mode: 'purchase', confirmPurchase: true }, manager);
  try {
    await entered;
    await assert.rejects(env.route(env.request, manager), /启动|暂停/);
    await assert.rejects(env.route({ ...env.request, type: 'batch.scanPageNow' }, manager), /启动|暂停/);
    assert.equal(env.sent.length, 0);
  } finally { release(); await starting; }
  assert.equal((await env.route(env.request, manager)).ok, true);
});
