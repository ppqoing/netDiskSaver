import test from 'node:test';
import assert from 'node:assert/strict';

// 只覆盖组头按钮所需的最小 DOM，避免把真实浏览器测试与本行为测试耦合。
class Element {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = new Map();
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.attributes = {};
  }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const matches = element => {
      if (selector === '.open-source') return element.className.split(' ').includes('open-source');
      if (selector === 'select[name="scan-page"]') return element.tagName === 'select' && element.name === 'scan-page';
      return false;
    };
    return this.children.flatMap(child => [
      ...(matches(child) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  get classList() {
    return {
      add: (...names) => { this.className = [...new Set([...this.className.split(' ').filter(Boolean), ...names])].join(' '); },
      toggle: (name, enabled) => {
        const names = new Set(this.className.split(' ').filter(Boolean));
        if (enabled) names.add(name); else names.delete(name);
        this.className = [...names].join(' ');
      },
    };
  }
}

test('同组切换重扫来源后，打开原网页实时使用已选 pageId，未选择仍用首来源', async t => {
  const oldDocument = globalThis.document;
  globalThis.document = { createElement: tag => new Element(tag) };
  t.after(() => { if (oldDocument) globalThis.document = oldDocument; else delete globalThis.document; });

  const { createGroupView } = await import('../batch/group-view.js?open-source=' + Math.random());
  const requests = [];
  const view = createGroupView({
    drafts: new Map(),
    autosave: { state: () => ({ status: 'pending' }) },
    root: new Element('main'),
    beforeAction: async () => {},
    sendCommand: async command => { requests.push(command); return { ok: true }; },
    getSelectedWindowId: () => undefined,
    retryFiles: async () => {},
    message: () => {}, onError: async () => {}, refresh: async () => {}, rerender: () => {},
    sizeText: () => '未知大小', labels: {},
  });
  const group = { id: 'group', name: '同组来源', url: 'https://forum.test/topic', pageIds: ['page-a', 'page-b'], version: 0, archivePwd: '', dirPath: '/' };
  const batch = {
    id: 'batch', status: 'paused', settings: {}, groups: [group], resources: [],
    pages: [
      { id: 'page-a', tabId: 11, title: '标签 A', url: group.url, status: 'failed', error: '超时' },
      { id: 'page-b', tabId: 22, title: '标签 B', url: group.url, status: 'failed', error: '超时' },
    ],
  };
  const card = view.renderGroup(batch, group, [], false, false);
  const open = card.querySelector('.open-source');
  await open.listeners.get('click')();
  assert.equal(requests.at(-1).pageId, 'page-a');

  const select = card.querySelector('select[name="scan-page"]');
  select.value = 'page-b';
  select.listeners.get('change')();
  await open.listeners.get('click')();
  assert.equal(requests.at(-1).pageId, 'page-b');
});
