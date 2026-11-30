import test from 'node:test';
import assert from 'node:assert/strict';
const navigation = await import('../workbench/navigation.js').catch(() => ({}));

// 只替代浏览器标签与存储，本地打开策略和待处理意图都由正式实现决定。
function fixture(existing = []) {
  assert.equal(typeof navigation.createWorkbenchOpener, 'function', '工作台需要单一的打开入口');
  const tabs = structuredClone(existing), values = {}, focused = [], events = [];
  const browser = { runtime: { id: 'abc', getURL: name => 'chrome-extension://abc/' + name, async sendMessage(msg) { events.push(msg); } },
    storage: { local: { async get(key) { return { [key]: values[key] }; }, async set(patch) { Object.assign(values, patch); }, async remove(key) { delete values[key]; } } },
    tabs: { async query() { return structuredClone(tabs); }, async create(options) { const tab = { id: 99 + tabs.length, windowId: 7, ...options }; tabs.push(tab); return tab; },
      async update(id, patch) { const tab = tabs.find(t => t.id === id); Object.assign(tab, patch); return tab; } },
    windows: { async update(id, patch) { focused.push(id); } } };
  return { open: navigation.createWorkbenchOpener(browser), tabs, focused, events };
}
test('并发点击图标只开一个综合工作台，不执行任务', async () => {
  const env = fixture(); await Promise.all([env.open({ windowId: 7 }), env.open({ windowId: 7 })]);
  assert.equal(env.tabs.length, 1); assert.equal(new URL(env.tabs[0].url).pathname, '/batch/manager.html');
  assert.equal(env.events.some(event => event.type === 'batch.command'), false);
});
test('图标复用另一个窗口中的休眠工作台，保留其工作区与批次', async () => {
  const url = 'chrome-extension://abc/batch/manager.html?view=dedup&batchId=old';
  const env = fixture([{ id: 2, windowId: 5, url, discarded: true }, { id: 3, windowId: 7, url: 'chrome-extension://abc/batch/manager.html.fake' }]);
  await env.open({ windowId: 7 }); assert.equal(env.tabs.length, 2); assert.equal(env.tabs[0].url, url); assert.deepEqual(env.focused, [5]);
  assert.equal(env.events.length, 0, '普通图标不发送切换视图或重绑消息');
});
test('明确的面板请求仅为目标工作台暂存来源意图，一次消费、不导航旧批次', async () => {
  const url = 'chrome-extension://abc/batch/manager.html?view=dedup&batchId=old';
  const env = fixture([{ id: 21, windowId: 3, pendingUrl: url }]);
  await env.open({ windowId: 7, view: 'batch', pikpakLocal: true, navigationIntent: true });
  assert.equal(env.tabs.length, 1); assert.equal(env.tabs[0].pendingUrl, url);
  assert.equal(await env.open.takeContext(22), null);
  const intent = await env.open.takeContext(21); assert.equal(intent.windowId, 7); assert.equal(intent.pikpakLocal, true); assert.equal(intent.view, 'batch');
  assert.equal(await env.open.takeContext(21), null);
});
test('不激活不同隐私模式的工作台或正离开工作台的标签', async () => {
  const url = 'chrome-extension://abc/batch/manager.html';
  const env = fixture([{ id: 1, windowId: 4, url, incognito: true }, { id: 2, windowId: 4, url, pendingUrl: 'https://fixture.test/' }]);
  await env.open({ windowId: 7 }); assert.equal(env.tabs.length, 3); assert.equal(env.tabs[2].windowId, 7);
});
