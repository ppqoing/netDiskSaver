import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireManualSource, resolveManualSource, sameManualUrl } from '../batch/manual-source.js';

const sourceUrl = 'https://forum.test/thread?id=31#reply';

// 定位失败必须给出可执行的重扫提示；新入口会自动开临时页，不要求先手动打开原网页。
function assertManualRescanHint(error) {
  assert.match(error.message, /重新扫描此页/);
  assert.ok(['tab_missing', 'tab_ambiguous'].includes(error.scanIssue));
  return true;
}

// 构造只允许查询标签的浏览器夹具，任何创建、聚焦或窗口 API 都视为契约违约。
function browserFixture({ oldTabs = [], allTabs = oldTabs, oldError, runtimeId = 'abc' } = {}) {
  const queries = [];
  const browser = {
    runtime: { id: runtimeId },
    tabs: {
      async query(filter) {
        queries.push(filter);
        if (filter.windowId !== undefined && oldError) throw new Error(oldError);
        return filter.windowId === undefined ? allTabs : oldTabs;
      },
      async create() { assert.fail('手动重扫定位不得创建标签'); },
      async update() { assert.fail('手动重扫定位不得聚焦标签'); },
    },
    windows: {
      async update() { assert.fail('手动重扫定位不得聚焦窗口'); },
    },
  };
  return { browser, queries };
}

test('sameManualUrl 只忽略普通锚点，不跨协议、路径、查询或前端路由', () => {
  assert.equal(sameManualUrl('https://forum.test/thread?id=31#one', 'https://forum.test/thread?id=31#two'), true);
  assert.equal(sameManualUrl('https://forum.test/thread?id=31', 'https://forum.test/thread?id=32'), false);
  assert.equal(sameManualUrl('https://forum.test/thread?id=31', 'https://forum.test/other?id=31'), false);
  assert.equal(sameManualUrl('https://forum.test/thread?id=31#/chapter-a', 'https://forum.test/thread?id=31#/chapter-b'), false);
  assert.equal(sameManualUrl('https://forum.test/#/different', 'https://forum.test/'), false);
  assert.equal(sameManualUrl('http://forum.test/thread?id=31', 'https://forum.test/thread?id=31'), false);
  assert.equal(sameManualUrl('chrome-extension://abc/batch/manager.html', 'chrome-extension://abc/batch/manager.html'), false);
});

test('显式打开并确认的标签优先于旧 tabId，并只查询标签清单', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const old = { id: 11, windowId: 7, url: sourceUrl, incognito: false };
  const opened = { id: 42, windowId: 9, url: 'https://forum.test/thread?id=31#new-anchor', incognito: false };
  const { browser, queries } = browserFixture({ oldTabs: [old], allTabs: [old, opened] });

  const result = await resolveManualSource(browser, page, { openedTabId: opened.id });

  assert.equal(result, opened);
  assert.deepEqual(queries, [{ windowId: 7 }, {}]);
});

test('原 tabId 优先于原窗口中的同址歧义', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const bound = { id: 11, windowId: 7, url: sourceUrl, incognito: false };
  const duplicate = { id: 12, windowId: 7, url: 'https://forum.test/thread?id=31#other-anchor', incognito: false };
  const { browser } = browserFixture({ oldTabs: [bound, duplicate] });

  assert.equal(await resolveManualSource(browser, page), bound);
});

test('没有优先标签时先采用原窗口唯一匹配，不被其他窗口同址页干扰', async () => {
  const page = { tabId: 99, windowId: 7, url: sourceUrl };
  const originalWindow = { id: 21, windowId: 7, url: sourceUrl, incognito: false };
  const otherWindow = { id: 22, windowId: 9, url: 'https://forum.test/thread?id=31#another-anchor', incognito: false };
  const { browser } = browserFixture({ oldTabs: [originalWindow], allTabs: [originalWindow, otherWindow] });

  assert.equal(await resolveManualSource(browser, page), originalWindow);
});

test('旧窗口关闭后只通过 tabs.query({}) 回退到所有窗口唯一匹配', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const relocated = { id: 42, windowId: 9, url: sourceUrl, incognito: false };
  const { browser, queries } = browserFixture({ oldError: 'No window with id: 7.', allTabs: [relocated] });

  assert.equal(await resolveManualSource(browser, page), relocated);
  assert.deepEqual(queries, [{ windowId: 7 }, {}]);
});

test('pendingUrl 优先，跨查询或正在导航到旧地址的标签均不匹配', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const queryChanged = { id: 11, windowId: 7, url: sourceUrl, pendingUrl: 'https://forum.test/thread?id=32', incognito: false };
  const { browser } = browserFixture({ oldTabs: [queryChanged], allTabs: [queryChanged] });

  await assert.rejects(resolveManualSource(browser, page), assertManualRescanHint);
});

test('私密模式不同、扩展页和多标签都不能被误选', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const privateTab = { id: 11, windowId: 7, url: sourceUrl, incognito: true };
  const ownPage = { id: 13, windowId: 9, url: 'chrome-extension://abc/batch/manager.html', incognito: false };
  const { browser } = browserFixture({ oldTabs: [privateTab], allTabs: [privateTab, ownPage] });

  await assert.rejects(resolveManualSource(browser, page), assertManualRescanHint);
});

test('无匹配或歧义都提示重新扫描此页，不创建或聚焦标签', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const cases = [
    [],
    [
      { id: 21, windowId: 8, url: sourceUrl, incognito: false },
      { id: 22, windowId: 9, url: 'https://forum.test/thread?id=31#other', incognito: false },
    ],
  ];
  for (const allTabs of cases) {
    const { browser } = browserFixture({ oldTabs: [], allTabs });
    await assert.rejects(resolveManualSource(browser, page), assertManualRescanHint);
  }
});

// 构造可控制标签生命周期事件的夹具，验证临时页只由本次扫描持有。
function lifecycleFixture({ oldTabs = [], allTabs = oldTabs, current, managerWindow = { id: 55, type: 'normal', incognito: false }, createResult, queryError } = {}) {
  const calls = { queries: [], creates: [], removed: [], windows: [] };
  const listeners = Object.fromEntries(['activated', 'updated', 'detached', 'attached'].map(name => {
    const handlers = new Set();
    return [name, {
      addListener(handler) { handlers.add(handler); },
      removeListener(handler) { handlers.delete(handler); },
      emit(...args) { for (const handler of [...handlers]) handler(...args); },
      get size() { return handlers.size; },
    }];
  }));
  const state = { current: current || createResult || { id: 99, windowId: managerWindow.id, url: '', pendingUrl: sourceUrl, active: false } };
  const browser = {
    runtime: { id: 'abc' },
    tabs: {
      async query(filter) {
        calls.queries.push(filter);
        if (queryError) throw queryError;
        return filter.windowId === undefined ? allTabs : oldTabs;
      },
      async create(details) {
        calls.creates.push(details);
        state.current = { ...state.current, ...(createResult || {}), id: (createResult || state.current).id || 99,
          windowId: (createResult || state.current).windowId || managerWindow.id, url: createResult?.url ?? '', pendingUrl: createResult?.pendingUrl };
        return { ...state.current };
      },
      async get(id) {
        if (id !== state.current.id) throw new Error('No tab with id: ' + id + '.');
        return { ...state.current };
      },
      async remove(id) {
        calls.removed.push(id);
      },
      onActivated: listeners.activated,
      onUpdated: listeners.updated,
      onDetached: listeners.detached,
      onAttached: listeners.attached,
    },
    windows: {
      async get(id) { calls.windows.push(id); if (id !== managerWindow.id) throw new Error('No window with id: ' + id + '.'); return { ...managerWindow }; },
    },
  };
  return { browser, calls, listeners, state };
}

test('acquireManualSource 排除本批其他页后复用唯一标签，不创建临时页', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const occupied = { id: 11, windowId: 7, url: sourceUrl, incognito: false };
  const reusable = { id: 12, windowId: 7, url: sourceUrl + '#other-anchor', incognito: false };
  const { browser } = browserFixture({ oldTabs: [occupied, reusable], allTabs: [occupied, reusable] });
  const result = await acquireManualSource(browser, page, { excludedTabIds: new Set([occupied.id]) });

  assert.equal(result.tab, reusable);
  assert.equal(result.release, undefined);
});

test('acquireManualSource 无匹配时在工作台同隐私窗口后台创建原址临时页，并返回请求原址', async () => {
  const page = { tabId: 11, windowId: 7, url: 'https://forum.test/thread?id=31#requested' };
  const env = lifecycleFixture({ allTabs: [], createResult: { id: 99, windowId: 55, url: 'about:blank', pendingUrl: page.url } });

  const result = await acquireManualSource(env.browser, page, { managerWindowId: 55 });

  assert.deepEqual(env.calls.creates, [{ url: page.url, active: false, windowId: 55 }]);
  assert.equal(result.tab.id, 99);
  assert.equal(result.tab.windowId, 55);
  assert.equal(result.tab.url, page.url);
  assert.equal(result.tab.pendingUrl, page.url);
  assert.equal(typeof result.release, 'function');
  await result.release();
  assert.deepEqual(env.calls.removed, [99]);
  assert.equal(env.listeners.activated.size, 0);
  assert.equal(env.listeners.updated.size, 0);
});

test('acquireManualSource 歧义时只打开批次快照原址，不读取同址候选副本', async () => {
  const page = { tabId: 11, windowId: 7, url: 'https://forum.test/thread?id=31#saved' };
  const candidateA = { id: 21, windowId: 8, url: 'https://forum.test/thread?id=31#candidate-a', incognito: false };
  const candidateB = { id: 22, windowId: 9, url: 'https://forum.test/thread?id=31#candidate-b', incognito: false };
  const env = lifecycleFixture({ allTabs: [candidateA, candidateB], createResult: { id: 99, windowId: 55, url: '', pendingUrl: page.url } });

  const result = await acquireManualSource(env.browser, page, { managerWindowId: 55 });

  assert.equal(result.tab.url, page.url);
  assert.equal(env.calls.creates[0].url, page.url);
  await result.release();
});

test('acquireManualSource 缺少可靠窗口、非网页地址或 tabs.query 故障时不创建临时页', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const missingWindow = lifecycleFixture({ allTabs: [] });
  await assert.rejects(acquireManualSource(missingWindow.browser, page, {}), /窗口/);
  assert.deepEqual(missingWindow.calls.creates, []);

  const privateMismatch = lifecycleFixture({ allTabs: [], managerWindow: { id: 55, type: 'normal', incognito: false } });
  await assert.rejects(acquireManualSource(privateMismatch.browser, page, { managerWindowId: 55, incognito: true }), /隐私/);
  assert.deepEqual(privateMismatch.calls.creates, []);

  const popupWindow = lifecycleFixture({ allTabs: [], managerWindow: { id: 55, type: 'popup', incognito: false } });
  await assert.rejects(acquireManualSource(popupWindow.browser, page, { managerWindowId: 55 }), /窗口/);
  assert.deepEqual(popupWindow.calls.creates, []);
  const invalid = lifecycleFixture({ allTabs: [] });
  await assert.rejects(acquireManualSource(invalid.browser, { ...page, url: 'chrome-extension://abc/batch/manager.html' }));
  assert.deepEqual(invalid.calls.creates, []);

  const failed = lifecycleFixture({ queryError: new Error('Permission denied') });
  await assert.rejects(acquireManualSource(failed.browser, page, { managerWindowId: 55 }), /Permission denied/);
  assert.deepEqual(failed.calls.creates, []);
});

test('临时页被激活、导航离开或移动后 release 均保留，不误关用户标签', async () => {
  for (const change of [
    env => env.listeners.activated.emit({ tabId: 99, windowId: 55 }),
    env => env.listeners.updated.emit(99, { url: 'https://forum.test/other' }, env.state.current),
    env => env.listeners.detached.emit(99, { oldWindowId: 55 }),
  ]) {
    const page = { tabId: 11, windowId: 7, url: sourceUrl };
    const env = lifecycleFixture({ allTabs: [] });
    const result = await acquireManualSource(env.browser, page, { managerWindowId: 55 });
    change(env);
    await result.release();
    assert.deepEqual(env.calls.removed, []);
  }
});

test('初始 about:blank 或空地址更新不算用户接管，原址提交后再去 about:blank 则保留', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const initial = lifecycleFixture({ allTabs: [], createResult: { id: 99, windowId: 55, url: 'about:blank' } });
  const first = await acquireManualSource(initial.browser, page, { managerWindowId: 55 });
  initial.listeners.updated.emit(99, { status: 'loading' }, { id: 99, windowId: 55, url: 'about:blank' });
  await first.release();
  assert.deepEqual(initial.calls.removed, [99]);

  const committed = lifecycleFixture({ allTabs: [], createResult: { id: 99, windowId: 55, url: page.url, pendingUrl: page.url } });
  const second = await acquireManualSource(committed.browser, page, { managerWindowId: 55 });
  committed.state.current = { id: 99, windowId: 55, url: 'about:blank', pendingUrl: '', active: false };
  committed.listeners.updated.emit(99, { url: 'about:blank' }, committed.state.current);
  await second.release();
  assert.deepEqual(committed.calls.removed, []);
});

test('release 清理失败只返回失败状态，不掩盖扫描结果', async () => {
  const page = { tabId: 11, windowId: 7, url: sourceUrl };
  const env = lifecycleFixture({ allTabs: [] });
  env.browser.tabs.remove = async () => { throw new Error('remove denied'); };
  const result = await acquireManualSource(env.browser, page, { managerWindowId: 55 });

  await assert.doesNotReject(result.release());
});
