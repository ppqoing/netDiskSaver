import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';

// 真实 Edge 夹具中的来源页数量；目标页排在前 50 个页面进度项之后。
const pageCount = 52;
const targetIndex = 51;
const targetLink = 'https://pan.baidu.com/s/1manual-rescan-target';
const retainedLink = 'https://pan.baidu.com/s/1manual-rescan-retained';
const extensionDir = process.env.PERF_TEST_EXTENSION_DIR;

// 只在本机正文中补一条链接，模拟用户打开超时页面后重新看到可提取内容。
async function addTargetLink(page) {
  await page.evaluate((url) => {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.textContent = '重新发现的资源';
    document.querySelector('article').append(document.createElement('p'), anchor);
  }, targetLink);
}

// 真实批次快照包含历史资源、页状态和组关系，避免用消息伪造扫描结果。
async function createOriginalBatch(page, baseUrl) {
  return page.evaluate(async ({ baseUrl, pageCount, targetIndex, retainedLink }) => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const urls = Array.from({ length: pageCount }, (_, index) => `${baseUrl}/source/${index}`);
    const sourceWindow = await chrome.windows.create({ url: urls, focused: false });
    for (let attempt = 0; attempt < 200; attempt++) {
      const tabs = await chrome.tabs.query({ windowId: sourceWindow.id });
      if (tabs.length === pageCount && tabs.every((tab) => tab.status === 'complete' && urls.includes(tab.url))) break;
      await new Promise((done) => setTimeout(done, 20));
      if (attempt === 199) throw new Error('本机批次来源页未全部加载');
    }
    const tabs = await chrome.tabs.query({ windowId: sourceWindow.id });
    let batch = createBatch({ windowId: sourceWindow.id, tabs, settings: { concurrency: 2, delaySeconds: 0, restoreDiscarded: false } });
    batch.mode = 'auto'; // 旧批次保留自动模式；手工补扫不得启动它。
    batch.status = 'paused';
    batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, title: '保留的历史页面', links: [{ url: retainedLink }] });
    batch.resources[0].status = 'pending_validation'; // 若误启动旧模式，此资源会被错误校验/转存。
    batch.resources[0].validation = null;
    const target = batch.pages[targetIndex];
    target.status = 'needs_attention';
    target.scanIssue = 'scan_timeout';
    target.error = '扫描超时（等待正文提取回包）';
    target.attempts = 1;
    await createBatchStore().putBatch(batch);
    return {
      batchId: batch.id,
      targetPageId: target.id,
      targetGroupId: batch.groups.find((group) => group.pageIds.includes(target.id)).id,
      targetUrl: target.url,
      beforePages: batch.pages.map((page) => ({ id: page.id, status: page.status })),
    };
  }, { baseUrl, pageCount, targetIndex, retainedLink });
}

// 建立两个真实同址来源页：首个保留历史 attempts，第二个供组卡明确选择后重扫。
async function createSameUrlBatch(page, baseUrl) {
  return page.evaluate(async (baseUrl) => {
    const { createBatch } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const sourceUrl = baseUrl + '/same-source';
    const sourceWindow = await chrome.windows.create({ url: [sourceUrl, sourceUrl], focused: false });
    for (let attempt = 0; attempt < 200; attempt++) {
      const tabs = await chrome.tabs.query({ windowId: sourceWindow.id });
      if (tabs.length === 2 && tabs.every((tab) => tab.status === 'complete' && tab.url === sourceUrl)) break;
      await new Promise((done) => setTimeout(done, 20));
      if (attempt === 199) throw new Error('同址来源页未全部加载');
    }
    const tabs = await chrome.tabs.query({ windowId: sourceWindow.id });
    const batch = createBatch({ windowId: sourceWindow.id, tabs, settings: { delaySeconds: 0, restoreDiscarded: false } });
    batch.mode = 'auto'; batch.status = 'paused';
    for (const page of batch.pages) {
      page.status = 'needs_attention'; page.scanIssue = 'scan_timeout'; page.error = '扫描超时（等待正文提取回包）'; page.attempts = page === batch.pages[0] ? 3 : 1;
    }
    await createBatchStore().putBatch(batch);
    return { batchId: batch.id, groupId: batch.groups[0].id, firstPageId: batch.pages[0].id, secondPageId: batch.pages[1].id };
  }, baseUrl);
}

// 旧来源窗口关闭后，把同一网页的片段地址和 query 干扰页放进新窗口，保留旧购买身份快照。
async function createRelocatedBatch(page, baseUrl) {
  return page.evaluate(async (baseUrl) => {
    const { createBatch } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const sourceUrl = baseUrl + '/relocated-source';
    const sourceWindow = await chrome.windows.create({ url: sourceUrl, focused: false });
    for (let attempt = 0; attempt < 200; attempt++) {
      const tabs = await chrome.tabs.query({ windowId: sourceWindow.id });
      if (tabs.length === 1 && tabs[0].status === 'complete' && tabs[0].url === sourceUrl) break;
      await new Promise((done) => setTimeout(done, 20));
      if (attempt === 199) throw new Error('旧来源页未完成加载');
    }
    const tabs = await chrome.tabs.query({ windowId: sourceWindow.id });
    const batch = createBatch({ windowId: sourceWindow.id, tabs, settings: { delaySeconds: 0, restoreDiscarded: false } });
    batch.mode = 'purchase'; batch.status = 'paused'; batch.purchaseWindowId = sourceWindow.id;
    const pageRecord = batch.pages[0];
    pageRecord.status = 'needs_attention'; pageRecord.purchaseRequired = true; pageRecord.scanIssue = 'scan_timeout';
    pageRecord.error = '扫描超时（等待正文提取回包）'; pageRecord.attempts = 1;
    pageRecord.purchase = { state: 'unknown', token: 'legacy-purchase-token', submittedAt: '2026-11-17T03:00:00.000Z', deadlineAt: Date.now() + 3600000, message: '旧购买身份' };
    await createBatchStore().putBatch(batch);
    return { batchId: batch.id, groupId: batch.groups[0].id, pageId: pageRecord.id, sourceUrl,
      oldWindowId: sourceWindow.id, oldTabId: pageRecord.tabId, purchase: structuredClone(pageRecord.purchase) };
  }, baseUrl);
}

// 目标页位于第 51 个待处理项之后时，组内手工补扫只能处理它本身。
test('Edge 超时页组内重新扫描只提取目标、保留其他 queued 且不启动旧模式', { timeout: 90000 }, async (t) => {
  const requests = []; // 仅记录本机页面请求，禁止测试触发购买或转存外部服务。
  const env = await launchFixture(t, {
    edge: true,
    root: extensionDir ? resolve(extensionDir) : undefined,
    panelDomains: ['127.0.0.1'],
    handleRequest(request, response) {
      requests.push(request.url);
      const index = /^\/source\/(\d+)/.exec(request.url)?.[1] || '0';
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>本机来源 ${index}</title><article id="source-content"><p>第 ${index} 个本机来源</p></article>`);
    },
  });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  const fixture = await createOriginalBatch(manager, env.baseUrl);
  const target = await env.browser.waitForTarget((item) => item.type() === 'page' && item.url() === fixture.targetUrl);
  await addTargetLink(await target.page());

  await manager.goto(env.origin + '/batch/manager.html?batchId=' + fixture.batchId);
  await manager.waitForFunction((count) => document.querySelectorAll('.resource-group').length === count, {}, pageCount);
  const targetScope = `.resource-group[data-group-id="${fixture.targetGroupId}"]`;
  await manager.waitForSelector(targetScope);
  assert.equal(await manager.$$eval('#pages .page-row', (rows) => rows.length), 50, '第 51 个待处理页应不出现在截断的进度列表中');
  const otherSourceRequestsBefore = requests.filter((url) => /\/source\/(?:[0-9]|[1-4][0-9]|50)$/.test(url)).length;

  await manager.$eval(targetScope, (card) => {
    const button = [...card.querySelectorAll('button')].find((item) => item.textContent.includes('重新扫描此页'));
    if (!button) throw new Error('目标网页组缺少“重新扫描此页”按钮');
    button.click();
  });
  try {
    await manager.waitForFunction(async ({ batchId, targetPageId }) => {
      const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
      const page = result.batch.pages.find((item) => item.id === targetPageId);
      return result.ok === true && page?.status === 'done' && result.batch.resources.some((row) => row.sources.some((source) => source.pageId === targetPageId));
    }, { timeout: 30000, polling: 150 }, { batchId: fixture.batchId, targetPageId: fixture.targetPageId });
  } catch (error) {
    const diagnostic = await manager.evaluate(async ({ batchId, targetPageId, targetScope }) => {
      let response, transportError = '';
      try { response = await chrome.runtime.sendMessage({ type: 'batch.get', batchId }); }
      catch (caught) { transportError = caught.message; }
      const page = response?.batch?.pages?.find((item) => item.id === targetPageId);
      const card = document.querySelector(targetScope);
      return {
        response: response ? { ok: response.ok, message: response.message || '', error: response.error || '' } : null,
        transportError,
        batch: response?.batch ? { status: response.batch.status, mode: response.batch.mode, revision: response.batch.revision } : null,
        page: page ? { status: page.status, error: page.error, scanIssue: page.scanIssue, attempts: page.attempts } : null,
        message: document.querySelector('#message')?.textContent || '',
        pageScanStatus: card?.querySelector('.page-scan-status')?.textContent || '',
        groupText: card?.textContent?.slice(0, 500) || '',
      };
    }, { batchId: fixture.batchId, targetPageId: fixture.targetPageId, targetScope });
    t.diagnostic('单页重扫等待失败：' + JSON.stringify(diagnostic));
    throw error;
  }
  await manager.waitForFunction((scope, url) => document.querySelector(scope)?.querySelector('input[name=url]')?.value === url, { timeout: 10000 }, targetScope, targetLink);

  const final = await manager.evaluate(async ({ batchId, targetPageId }) => {
    const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
    const target = result.batch.pages.find((page) => page.id === targetPageId);
    return {
      mode: result.batch.mode,
      status: result.batch.status,
      pages: result.batch.pages.map(({ id, status, error, scanIssue, attempts }) => ({ id, status, error, scanIssue, attempts })),
      target,
      resources: result.batch.resources.map(({ url, status, mode, sources, purchase }) => ({ url, status, mode, sources, purchase })),
    };
  }, { batchId: fixture.batchId, targetPageId: fixture.targetPageId });

  assert.equal(final.mode, 'auto', '手工补扫不能启动或改写旧批次模式');
  assert.equal(final.status, 'paused', '手工补扫不能启动旧批次调度器');
  assert.equal(final.target.status, 'done');
  assert.equal(final.target.error, '');
  assert.equal(final.target.scanIssue, undefined);
  assert.equal(final.target.attempts, 2);
  assert.deepEqual(final.pages.filter((page) => page.id !== fixture.targetPageId).map(({ id, status }) => ({ id, status })),
    fixture.beforePages.filter((page) => page.id !== fixture.targetPageId), '其他页面状态必须保持原 queued/已扫描快照');
  assert.deepEqual(final.resources.map((row) => row.url).sort(), [retainedLink, targetLink].sort());
  assert.equal(final.resources.find((row) => row.url === retainedLink)?.status, 'pending_validation', '旧资源不得被启动旧模式校验或转存');
  assert.equal(final.resources.find((row) => row.url === targetLink)?.status, 'pending_validation');
  assert.ok(final.resources.every((row) => !row.purchase && !['cloud_saved', 'local_saved', 'saving', 'pending_confirmation'].includes(row.status)), '补扫不得购买或转存');
  assert.equal(requests.filter((url) => /\/source\/(?:[0-9]|[1-4][0-9]|50)$/.test(url)).length, otherSourceRequestsBefore, '补扫不应重新请求其他 queued 页面');
});

// 同址页必须由用户选择具体标签；重扫第二页不能误用组内首个 pageId。
test('Edge 同址双标签选择第二个来源后只重扫第二页', { timeout: 60000 }, async (t) => {
  const env = await launchFixture(t, {
    edge: true,
    root: extensionDir ? resolve(extensionDir) : undefined,
    panelDomains: ['127.0.0.1'],
    handleRequest(request, response) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>同址来源</title><article><a href="https://pan.baidu.com/s/1same-rescan-result">同址提取结果</a></article>');
    },
  });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  const fixture = await createSameUrlBatch(manager, env.baseUrl);
  await manager.goto(env.origin + '/batch/manager.html?batchId=' + fixture.batchId);
  await manager.waitForSelector(`.resource-group[data-group-id="${fixture.groupId}"]`);
  const scope = `.resource-group[data-group-id="${fixture.groupId}"]`;
  const selector = scope + ' select[name="scan-page"]';
  assert.equal(await manager.$eval(selector, (element) => element.options.length - 1), 2, '占位项之外应有两个真实来源标签');
  await manager.select(selector, fixture.secondPageId);
  assert.equal(await manager.$eval(selector, (element) => element.value), fixture.secondPageId, '组卡必须先锁定第二个真实标签');
  await manager.$eval(scope + ' button.rescan-page', (button) => button.click());
  try {
    await manager.waitForFunction(async ({ batchId, firstPageId, secondPageId }) => {
      const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
      const first = result.batch.pages.find((page) => page.id === firstPageId);
      const second = result.batch.pages.find((page) => page.id === secondPageId);
      return result.ok === true && first?.attempts === 3 && second?.status === 'done' && second.attempts === 2;
    }, { timeout: 30000, polling: 150 }, fixture);
  } catch (error) {
    const diagnostic = await manager.evaluate(async ({ batchId, firstPageId, secondPageId, scope }) => {
      let response, transportError = '';
      try { response = await chrome.runtime.sendMessage({ type: 'batch.get', batchId }); }
      catch (caught) { transportError = caught.message; }
      const first = response?.batch?.pages?.find((page) => page.id === firstPageId);
      const second = response?.batch?.pages?.find((page) => page.id === secondPageId);
      return { response: response ? { ok: response.ok, message: response.message || '' } : null, transportError,
        first: first && { status: first.status, attempts: first.attempts, error: first.error },
        second: second && { status: second.status, attempts: second.attempts, error: second.error },
        message: document.querySelector('#message')?.textContent || '',
        status: document.querySelector(scope + ' .page-scan-status')?.textContent || '' };
    }, { ...fixture, scope });
    t.diagnostic('同址第二标签重扫等待失败：' + JSON.stringify(diagnostic));
    throw error;
  }
  const result = await manager.evaluate(async (batchId) => chrome.runtime.sendMessage({ type: 'batch.get', batchId }), fixture.batchId);
  const first = result.batch.pages.find((page) => page.id === fixture.firstPageId);
  const second = result.batch.pages.find((page) => page.id === fixture.secondPageId);
  assert.equal(first.attempts, 3);
  assert.equal(first.status, 'needs_attention');
  assert.equal(second.status, 'done');
  assert.equal(second.attempts, 2);
  assert.ok(result.batch.resources.some((row) => row.sources.some((source) => source.pageId === fixture.secondPageId)), '提取结果必须归属第二个来源页');
});

// 旧窗口消失后，组卡打开的跨窗口片段标签必须成为唯一重扫来源；query 页只是干扰项。
test('Edge 旧窗口消失后打开片段来源再重扫，不回到旧购买身份', { timeout: 60000 }, async (t) => {
  const requests = [];
  const correctLink = 'https://pan.baidu.com/s/1relocated-correct';
  const wrongQueryLink = 'https://pan.baidu.com/s/1relocated-query';
  const env = await launchFixture(t, {
    edge: true,
    root: extensionDir ? resolve(extensionDir) : undefined,
    panelDomains: ['127.0.0.1'],
    handleRequest(request, response) {
      requests.push({ method: request.method, url: request.url });
      const query = new URL(request.url, 'http://127.0.0.1').search;
      const link = query ? wrongQueryLink : correctLink;
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>迁移来源</title><article><a href="${link}">${query ? 'query干扰页' : '片段目标页'}</a></article>`);
    },
  });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  const fixture = await createRelocatedBatch(manager, env.baseUrl);
  await env.worker.evaluate((windowId) => chrome.windows.remove(windowId), fixture.oldWindowId);
  const replacement = await env.worker.evaluate(async ({ sourceUrl }) => {
    const targetUrl = sourceUrl + '#replacement';
    const queryUrl = sourceUrl + '?page=2';
    const window = await chrome.windows.create({ url: [targetUrl, queryUrl], focused: false });
    for (let attempt = 0; attempt < 200; attempt++) {
      const tabs = await chrome.tabs.query({ windowId: window.id });
      if (tabs.length === 2 && tabs.every((tab) => tab.status === 'complete')) {
        const target = tabs.find((tab) => tab.url === targetUrl), query = tabs.find((tab) => tab.url === queryUrl);
        if (target && query) return { windowId: window.id, targetTabId: target.id, queryTabId: query.id, targetUrl, queryUrl };
      }
      await new Promise((done) => setTimeout(done, 20));
      if (attempt === 199) throw new Error('新窗口片段/查询来源页未完成加载');
    }
  }, { sourceUrl: fixture.sourceUrl });

  await manager.goto(env.origin + '/batch/manager.html?batchId=' + fixture.batchId);
  const scope = `.resource-group[data-group-id="${fixture.groupId}"]`;
  await manager.waitForSelector(scope);
  await manager.$eval(scope + ' button.open-source', (button) => button.click());
  const focused = await env.worker.evaluate(async ({ windowId, targetTabId, targetUrl }) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const window = await chrome.windows.get(windowId, { populate: true });
      const target = window.tabs.find((tab) => tab.id === targetTabId);
      if (target?.active && target.url === targetUrl) return { tabId: target.id, windowId: target.windowId, tabs: window.tabs.map((tab) => ({ id: tab.id, url: tab.url })) };
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error('组卡打开原网页未激活新窗口片段标签');
  }, replacement);
  assert.equal(focused.tabId, replacement.targetTabId);
  assert.ok(focused.tabs.some((tab) => tab.id === replacement.queryTabId && tab.url === replacement.queryUrl));

  await manager.$eval(scope + ' button.rescan-page', (button) => button.click());
  try {
    await manager.waitForFunction(async ({ batchId, pageId, oldTabId, oldWindowId }) => {
      const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
      const page = result.batch.pages.find((item) => item.id === pageId);
      return result.ok === true && page?.status === 'done' && page.tabId === oldTabId && page.windowId === oldWindowId &&
        result.batch.resources.some((row) => row.url === 'https://pan.baidu.com/s/1relocated-correct' && row.sources.some((source) => source.pageId === pageId));
    }, { timeout: 30000, polling: 150 }, { batchId: fixture.batchId, pageId: fixture.pageId, oldTabId: fixture.oldTabId, oldWindowId: fixture.oldWindowId });
  } catch (error) {
    const diagnostic = await manager.evaluate(async ({ batchId, pageId, scope }) => {
      let response, transportError = '';
      try { response = await chrome.runtime.sendMessage({ type: 'batch.get', batchId }); }
      catch (caught) { transportError = caught.message; }
      const page = response?.batch?.pages?.find((item) => item.id === pageId);
      return { response: response ? { ok: response.ok, message: response.message || '' } : null, transportError,
        page: page && { status: page.status, error: page.error, scanIssue: page.scanIssue, tabId: page.tabId, windowId: page.windowId, attempts: page.attempts },
        message: document.querySelector('#message')?.textContent || '', status: document.querySelector(scope + ' .page-scan-status')?.textContent || '' };
    }, { batchId: fixture.batchId, pageId: fixture.pageId, scope });
    t.diagnostic('跨窗口片段重扫等待失败：' + JSON.stringify(diagnostic));
    throw error;
  }

  const final = await manager.evaluate(async (batchId) => {
    const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
    const batches = await chrome.runtime.sendMessage({ type: 'batch.list' });
    return { result, batches };
  }, fixture.batchId);
  const page = final.result.batch.pages.find((item) => item.id === fixture.pageId);
  assert.equal(final.result.ok, true);
  assert.equal(final.result.batch.status, 'paused');
  assert.equal(final.result.batch.mode, 'purchase');
  assert.equal(final.result.batch.purchaseWindowId, fixture.oldWindowId);
  assert.equal(page.status, 'done');
  assert.equal(page.attempts, 2);
  assert.equal(page.tabId, fixture.oldTabId, '跨窗口补扫不得持久改写历史标签编号');
  assert.equal(page.windowId, fixture.oldWindowId, '跨窗口补扫不得持久改写历史窗口编号');
  assert.deepEqual(page.purchase, fixture.purchase, '重扫不得改写旧购买令牌、状态或提交时间');
  assert.equal(final.batches.ok, true);
  assert.equal(final.batches.batches.filter((item) => item.id === fixture.batchId).length, 1, '不得新建批次');
  const relocated = final.result.batch.resources.find((row) => row.url === correctLink);
  assert.ok(relocated && relocated.groupId === fixture.groupId && relocated.status === 'pending_validation', '应把片段目标页的新提取挂回原网页组');
  assert.ok(relocated.sources.some((source) => source.pageId === fixture.pageId && source.tabId === fixture.oldTabId), '资源来源必须保留历史标签身份，只按 pageId 归属原网页组');
  assert.equal(final.result.batch.resources.some((row) => row.url === wrongQueryLink), false, '不得误扫 query 干扰页');
  assert.equal(final.result.batch.resources.some((row) => ['cloud_saved', 'local_saved', 'saving', 'pending_confirmation'].includes(row.status)), false, '不得购买或转存');
  assert.equal(requests.some((request) => request.method !== 'GET' || /buy|save|transfer/i.test(request.url)), false);
  await assert.rejects(() => env.worker.evaluate((windowId) => chrome.windows.get(windowId), fixture.oldWindowId), /No window with id/i);
});

// 无原帖标签时直接重扫；临时来源页只为本次提取存在，工作台与旧购买身份保持不变。
test('Edge 无原帖时直接重扫并回收无人接管临时页', { timeout: 60000 }, async (t) => {
  const requests = [];
  const directLink = 'https://pan.baidu.com/s/1direct-rescan-temp';
  const env = await launchFixture(t, {
    edge: true,
    root: extensionDir ? resolve(extensionDir) : undefined,
    panelDomains: ['127.0.0.1'],
    handleRequest(request, response) {
      requests.push({ method: request.method, url: request.url });
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>临时重扫来源</title><article><a href="${directLink}">临时页提取结果</a></article>`);
    },
  });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  const fixture = await createRelocatedBatch(manager, env.baseUrl);
  await env.worker.evaluate((windowId) => chrome.windows.remove(windowId), fixture.oldWindowId);

  await manager.goto(env.origin + '/batch/manager.html?batchId=' + fixture.batchId);
  const managerUrl = manager.url();
  const scope = `.resource-group[data-group-id="${fixture.groupId}"]`;
  await manager.waitForSelector(scope);
  await manager.bringToFront();
  const before = await env.worker.evaluate(async ({ sourceUrl, managerUrl }) => {
    const tabs = await chrome.tabs.query({});
    return {
      sourceTabs: tabs.filter((tab) => (tab.pendingUrl || tab.url) === sourceUrl).map(({ id, windowId }) => ({ id, windowId })),
      managerTabs: tabs.filter((tab) => tab.url === managerUrl).map(({ id, windowId, active }) => ({ id, windowId, active })),
    };
  }, { sourceUrl: fixture.sourceUrl, managerUrl });
  assert.deepEqual(before.sourceTabs, [], '旧窗口关闭后不应残留原帖标签');
  assert.ok(before.managerTabs.length, '重扫前工作台标签必须存在');
  assert.equal(await manager.evaluate(() => document.hasFocus()), true, '重扫前工作台应位于前台');

  // 记录本次精确来源地址的创建/关闭事件，避免只凭最终无标签猜测临时页已回收。
  await env.worker.evaluate((sourceUrl) => {
    const probe = { sourceUrl, ids: new Set(), events: [] };
    probe.onCreated = (tab) => {
      if ((tab.pendingUrl || tab.url) !== sourceUrl) return;
      probe.ids.add(tab.id); probe.events.push({ type: 'created', id: tab.id, windowId: tab.windowId });
    };
    probe.onUpdated = (tabId, changeInfo, tab) => {
      if ((changeInfo.url || tab.url || tab.pendingUrl) !== sourceUrl) return;
      probe.ids.add(tabId); probe.events.push({ type: 'updated', id: tabId, windowId: tab.windowId });
    };
    probe.onRemoved = (tabId, removeInfo) => {
      if (!probe.ids.has(tabId)) return;
      probe.events.push({ type: 'removed', id: tabId, windowId: removeInfo.windowId });
    };
    chrome.tabs.onCreated.addListener(probe.onCreated);
    chrome.tabs.onUpdated.addListener(probe.onUpdated);
    chrome.tabs.onRemoved.addListener(probe.onRemoved);
    globalThis.__manualRescanTempProbe = probe;
  }, fixture.sourceUrl);

  await manager.$eval(scope + ' button.rescan-page', (button) => button.click());
  try {
    await manager.waitForFunction(async ({ batchId, pageId }) => {
      const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
      const page = result.batch.pages.find((item) => item.id === pageId);
      return result.ok === true && page?.status === 'done' && page.tabId !== undefined &&
        result.batch.resources.some((row) => row.url === 'https://pan.baidu.com/s/1direct-rescan-temp' && row.sources.some((source) => source.pageId === pageId));
    }, { timeout: 30000, polling: 150 }, { batchId: fixture.batchId, pageId: fixture.pageId });
  } catch (error) {
    const diagnostic = await manager.evaluate(async ({ batchId, pageId, scope }) => {
      let response, transportError = '';
      try { response = await chrome.runtime.sendMessage({ type: 'batch.get', batchId }); }
      catch (caught) { transportError = caught.message; }
      const page = response?.batch?.pages?.find((item) => item.id === pageId);
      return { response: response ? { ok: response.ok, message: response.message || '' } : null, transportError,
        page: page && { status: page.status, error: page.error, scanIssue: page.scanIssue, tabId: page.tabId, windowId: page.windowId, attempts: page.attempts },
        message: document.querySelector('#message')?.textContent || '', status: document.querySelector(scope + ' .page-scan-status')?.textContent || '' };
    }, { batchId: fixture.batchId, pageId: fixture.pageId, scope });
    t.diagnostic('无原帖直接重扫等待失败：' + JSON.stringify(diagnostic));
    throw error;
  }

  const final = await manager.evaluate(async (batchId) => {
    const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
    const batches = await chrome.runtime.sendMessage({ type: 'batch.list' });
    return { result, batches };
  }, fixture.batchId);
  const page = final.result.batch.pages.find((item) => item.id === fixture.pageId);
  const relocated = final.result.batch.resources.find((row) => row.url === directLink);
  assert.equal(final.result.ok, true);
  assert.equal(final.result.batch.status, 'paused');
  assert.equal(final.result.batch.mode, 'purchase');
  assert.equal(final.result.batch.purchaseWindowId, fixture.oldWindowId);
  assert.equal(page.status, 'done');
  assert.equal(page.attempts, 2);
  assert.equal(page.tabId, fixture.oldTabId, '临时页扫描不得改写历史标签编号');
  assert.equal(page.windowId, fixture.oldWindowId, '临时页扫描不得改写历史窗口编号');
  assert.deepEqual(page.purchase, fixture.purchase, '临时页扫描不得改写旧购买身份');
  assert.ok(relocated && relocated.groupId === fixture.groupId && relocated.status === 'pending_validation', '临时页提取必须归入原网页组');
  assert.ok(relocated.sources.some((source) => source.pageId === fixture.pageId && source.tabId === fixture.oldTabId), '资源来源必须保留历史身份');
  assert.equal(final.result.batch.resources.some((row) => ['cloud_saved', 'local_saved', 'saving', 'pending_confirmation'].includes(row.status)), false, '不得购买或转存');
  assert.equal(final.batches.batches.filter((item) => item.id === fixture.batchId).length, 1, '不得新建批次');
  assert.equal(requests.some((request) => request.method !== 'GET' || /buy|save|transfer/i.test(request.url)), false, '不得发出购买或转存请求');

  const after = await env.worker.evaluate(async ({ sourceUrl, managerUrl }) => {
    const probe = globalThis.__manualRescanTempProbe;
    const tabs = await chrome.tabs.query({});
    const result = { remaining: tabs.filter((tab) => (tab.pendingUrl || tab.url) === sourceUrl).map(({ id, windowId }) => ({ id, windowId })),
      managerTabs: tabs.filter((tab) => tab.url === managerUrl).map(({ id, windowId, active }) => ({ id, windowId, active })), events: probe?.events || [] };
    if (probe) {
      chrome.tabs.onCreated.removeListener(probe.onCreated); chrome.tabs.onUpdated.removeListener(probe.onUpdated); chrome.tabs.onRemoved.removeListener(probe.onRemoved);
    }
    delete globalThis.__manualRescanTempProbe;
    return result;
  }, { sourceUrl: fixture.sourceUrl, managerUrl });
  assert.deepEqual(after.remaining, [], '无人接管临时页完成后必须关闭');
  const created = after.events.find((event) => event.type === 'created' || event.type === 'updated');
  assert.ok(created, '应观察到本次重扫创建临时页');
  assert.ok(after.events.some((event) => event.type === 'removed' && event.id === created.id), '临时页完成后必须收到关闭事件');
  assert.ok(after.managerTabs.some((tab) => tab.active), '重扫完成后工作台仍应位于前台');
  assert.equal(await manager.evaluate(() => document.hasFocus()), true, '重扫完成后工作台仍应获得焦点');
});
