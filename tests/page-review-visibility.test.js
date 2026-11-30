import test from 'node:test';
import assert from 'node:assert/strict';

// 小型文档替身：保留真实视图和自动保存逻辑，只替换浏览器 DOM 与消息边界。
class ReviewElement {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.dataset = {}; this.listeners = new Map();
    this.classList = { toggle() {} }; this.textContent = '';
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {}
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  contains(element) { return this.children.includes(element) || this.children.some(child => child.contains(element)); }
  matches(selector) { return selector.split(',').includes(this.tagName); }
  querySelectorAll(selector) {
    const matches = element => selector === '[data-autosave-key]' ? !!element.dataset.autosaveKey
      : selector.startsWith('.') ? (element.className || '').split(' ').includes(selector.slice(1)) : element.tagName === selector;
    return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
}

// 每次导入真实页面入口；虚拟计时器让隐藏/前台切换可精确排列，无驻留服务。
async function installReview(t, hidden = false) {
  const root = new ReviewElement(), context = new ReviewElement(), notice = new ReviewElement();
  const listeners = new Map(), timers = new Map(), requests = [];
  let sequence = 0, onMessage, revision = 1, pendingGet;
  const snapshot = () => ({ id: 'batch', revision, status: 'paused', createdAt: '2026-11-16',
    page: { status: 'done' }, resources: [], groups: [{ id: 'group', version: revision, name: '原名称', url: 'https://fixture.test/', dirPath: '/目录' }] });
  const doc = { hidden, activeElement: null, querySelector: selector => ({ '#group': root, '#context': context, '#notice': notice })[selector],
    createElement: tag => new ReviewElement(tag), addEventListener: (type, listener) => listeners.set(type, listener) };
  const browser = { runtime: { onMessage: { addListener: listener => { onMessage = listener; } }, async sendMessage(command) {
    requests.push(command);
    if (command.type === 'pageReview.change') { revision++; return { ok: true, batch: { ...snapshot(), groups: [{ ...snapshot().groups[0], ...command.patch }] } }; }
    if (pendingGet) return pendingGet;
    return { ok: true, batch: snapshot() };
  } } };
  const globals = { document: doc, location: { search: '?batchId=batch' }, chrome: browser, window: {}, parent: {} };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  }
  t.mock.method(globalThis, 'setTimeout', callback => { const id = ++sequence; timers.set(id, callback); return id; });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  await import(`../workbench/page-review.js?visibility=${Math.random()}`); await settle();
  return { root, context, notice, requests, snapshot, settle,
    update: () => onMessage({ type: 'batch.updated', batchId: 'batch' }),
    remove: () => onMessage({ type: 'batch.deleted', batchId: 'batch' }),
    visibility: async value => { doc.hidden = value; listeners.get('visibilitychange')(); await settle(); },
    advance: async () => { const callbacks = [...timers.values()]; timers.clear(); for (const callback of callbacks) callback(); await settle(); },
    defer: value => { pendingGet = value; }, revision: value => { revision = value; } };
}

test('隐藏结果页不因进度读取或渲染，回前台只读取最新一次', async t => {
  const env = await installReview(t);
  assert.equal(env.requests.length, 1);
  const card = env.root.children[0];
  env.update(); await env.visibility(true); // 隐藏时连已排队的刷新也应取消。
  for (let i = 0; i < 20; i++) env.update();
  await env.advance();
  assert.equal(env.requests.length, 1);
  assert.equal(env.root.children[0], card);
  env.revision(20); await env.visibility(false);
  assert.equal(env.requests.length, 2);
  assert.notEqual(env.root.children[0], card);
});

test('初始隐藏不读取，删除后迟到的读取响应不得恢复结果', async t => {
  const env = await installReview(t, true);
  assert.equal(env.requests.length, 0);
  await env.visibility(false);
  assert.equal(env.requests.length, 1);
  let complete; env.defer(new Promise(resolve => { complete = resolve; }));
  env.update(); await env.advance();
  const old = env.snapshot(); env.remove();
  complete({ ok: true, batch: old }); await env.settle();
  assert.equal(env.root.children.length, 0);
  await env.visibility(true); await env.visibility(false); env.update(); await env.advance();
  assert.equal(env.requests.length, 2);
});

test('切到后台仍提交输入草稿，前台通知仍更新页内结果', async t => {
  const env = await installReview(t);
  const input = env.root.querySelectorAll('input').find(element => element.name === 'name');
  input.value = '已校准'; input.listeners.get('input')();
  await env.visibility(true);
  assert.equal(env.requests.filter(command => command.type === 'pageReview.change').length, 1);
  assert.equal(env.requests.find(command => command.type === 'pageReview.change').patch.name, '已校准');
  await env.visibility(false);
  const before = env.requests.length;
  env.update(); env.update(); await env.advance();
  assert.equal(env.requests.length, before + 1);
});
