import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';

// 可切换到旧解压包对照；相同断言用于验证新旧包的行为差异。
const comparisonRoot = process.env.PERF_TEST_EXTENSION_DIR;
const groupCount = 577; // 每组一条资源，不创建对应的真实网页标签。

test('Edge 单组 577 行进度只替换变化行，保留组壳、其他行和编辑焦点', { timeout: 120000 }, async (t) => {
  const env = await launchFixture(t, { edge: true, root: comparisonRoot ? resolve(comparisonRoot) : undefined });
  const seed = await env.browser.newPage();
  await seed.goto(env.origin + '/batch/manager.html'); await seed.waitForSelector('#filter');
  const id = await seed.evaluate(async () => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const own = await chrome.tabs.getCurrent();
    let batch = createBatch({ id: 'perf-one-group-577', windowId: own.windowId,
      tabs: [{ id: 900000, url: 'http://127.0.0.1/one-group', title: '单组多链接' }] });
    batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url,
      links: Array.from({ length: 577 }, (_, index) => ({ url: 'https://pan.baidu.com/s/1Long' + index })) });
    batch.status = 'completed'; await createBatchStore().putBatch(batch); return batch.id;
  });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html?batchId=' + id);
  await manager.waitForFunction(() => document.querySelectorAll('.resource-card').length === 577);
  await manager.evaluate(() => {
    window.__longGroup = document.querySelector('.resource-group');
    window.__longRows = [...document.querySelectorAll('.resource-card')];
  });
  async function progress(index, title) { // 真实入库并通知工作台，不直接调用内部渲染方法。
    await seed.evaluate(async ({ id, index, title }) => {
      const { createBatchStore } = await import('./store.js');
      await createBatchStore().updateBatch(id, batch => {
        const row = batch.resources[index]; row.resourceName = title; row.version++;
        if (index === 0) { row.pwd = 'ABCD'; batch.groups[0].dirPath = '/焦点新目录'; }
        row.validation = { status: 'valid', message: '合成校验结果' }; return batch;
      });
      await chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id });
    }, { id, index, title });
    await manager.waitForFunction(title => [...document.querySelectorAll('.resource-name')].some(node => node.textContent.includes(title)), { timeout: 5000 }, title);
  }
  await progress(288, '中间行新进度');
  const retention = await manager.evaluate(() => ({
    shell: document.querySelector('.resource-group') === window.__longGroup,
    retained: window.__longRows.filter(row => row.isConnected).length,
    changed: !window.__longRows[288].isConnected,
    large: window.__longGroup.classList.contains('large-resource-group'),
  }));
  assert.deepEqual(retention, { shell: true, retained: 576, changed: true, large: true });
  await manager.evaluate(() => {
    const input = document.querySelector('.resource-card input[name=pwd]');
    input.focus(); window.__longEditing = input;
  });
  await progress(289, '编辑期间另一行更新');
  assert.equal(await manager.evaluate(() => document.activeElement === window.__longEditing && window.__longEditing.isConnected), true);
  await progress(0, '焦点行的新进度');
  assert.equal(await manager.evaluate(() => document.activeElement === window.__longEditing && window.__longEditing.value === '' &&
    window.__longEditing.closest('.resource-card').querySelector('.destination-path').textContent.includes('/焦点新目录')), true);
  await manager.evaluate(() => document.querySelectorAll('.resource-card input[name=pwd]')[1].focus());
  await manager.waitForFunction(() => !window.__longEditing.isConnected && document.querySelector('.resource-card input[name=pwd]').value === 'ABCD');
  await manager.select('#filter', 'failed');
  await manager.waitForFunction(() => !document.querySelector('.resource-card'));
  await manager.select('#filter', 'all');
  await manager.waitForFunction(() => document.querySelectorAll('.resource-card').length === 577);
});

test('Edge 空工作台默认勾选恢复休眠网页', { timeout: 30000 }, async (t) => {
  const env = await launchFixture(t, { edge: true, root: comparisonRoot ? resolve(comparisonRoot) : undefined });
  const manager = await env.browser.newPage(); // 独立配置保证没有最近批次或旧规则干扰默认值。
  await manager.goto(env.origin + '/batch/manager.html');
  await manager.waitForSelector('#restore-discarded');
  assert.equal(await manager.$eval('#restore-discarded', input => input.checked), true);
});

test('Edge 577 组真实工作台：单组进度保留其他卡片，末尾编辑和筛选可用', { timeout: 120000 }, async (t) => {
  const env = await launchFixture(t, { edge: true, root: comparisonRoot ? resolve(comparisonRoot) : undefined });
  const seed = await env.browser.newPage(); // 单独扩展页负责入库，避免修改管理页内部状态。
  await seed.goto(env.origin + '/batch/manager.html');
  await seed.waitForSelector('#filter');
  const fixture = await seed.evaluate(async (count) => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const own = await chrome.tabs.getCurrent(); // 使用真实窗口身份，但来源页全部是本地合成快照。
    let batch = createBatch({ id: 'perf-577', windowId: own.windowId,
      tabs: Array.from({ length: count }, (_, index) => ({ id: 900000 + index,
        url: 'http://127.0.0.1/perf-source/' + index, title: '性能资源组 ' + index })) });
    batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, title: batch.pages[0].title,
      links: [{ url: 'https://pan.baidu.com/s/1Perf0000', platform: 'baidu', pwd: '' }] });
    const template = batch.resources[0]; // 正式模型生成完整行，再复制为彼此独立的分享与来源。
    batch.resources = batch.groups.map((group, index) => {
      const page = batch.pages[index], row = structuredClone(template);
      page.status = 'done'; page.purchaseRequired = false;
      group.version = 1;
      return { ...row, id: 'perf-row-' + index, groupId: group.id, name: group.name, dirPath: group.dirPath,
        key: 'https://pan.baidu.com/s/1Perf' + index, url: 'https://pan.baidu.com/s/1Perf' + index,
        sources: [{ pageId: page.id, tabId: page.tabId, url: page.url, title: page.title }] };
    });
    batch.status = 'completed';
    await createBatchStore().putBatch(batch);
    return { id: batch.id, first: batch.groups[0].id, last: batch.groups.at(-1).id };
  }, groupCount);
  const manager = await env.browser.newPage(); // 独立工作台从 IndexedDB 正常加载全部数据。
  const errors = []; // 收集真实页面异常，不能让性能采样掩盖功能失败。
  manager.on('pageerror', error => errors.push(error.message));
  await manager.evaluateOnNewDocument((count) => {
    window.__firstPaint = new Promise((done) => {
      const observer = new MutationObserver(() => {
        if (document.querySelectorAll('.resource-card').length !== count) return;
        observer.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now())));
      });
      observer.observe(document, { childList: true, subtree: true });
    });
  }, groupCount);
  await manager.goto(env.origin + '/batch/manager.html?batchId=' + fixture.id);
  const firstPaintMs = await manager.evaluate(() => window.__firstPaint);
  assert.equal(await manager.$$eval('.resource-group', groups => groups.length), groupCount);
  assert.equal(await manager.$$eval('.resource-card', cards => cards.length), groupCount);
  await manager.evaluate((changedGroup) => {
    const root = document.querySelector('#resources'); // 仅采样资源区，不把摘要和日志的变化算作卡片替换。
    const original = [...root.querySelectorAll('.resource-group')].filter(group => group.dataset.groupId !== changedGroup);
    const originalRows = original.map(group => group.querySelector('.resource-card'));
    const started = performance.now();
    let addedGroups = 0, removedGroups = 0; // 记录单次快照实际产生的组级 DOM 增删。
    window.__updateSample = new Promise((done) => {
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const item of record.addedNodes) if (item.nodeType === 1) addedGroups += Number(item.matches('.resource-group')) + item.querySelectorAll('.resource-group').length;
          for (const item of record.removedNodes) if (item.nodeType === 1) removedGroups += Number(item.matches('.resource-group')) + item.querySelectorAll('.resource-group').length;
        }
        if (!root.querySelector('.resource-name')?.textContent.includes('单组进度已更新')) return;
        observer.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => done({
          updatePaintMs: performance.now() - started, addedGroups, removedGroups,
          unchangedGroupsRetained: original.filter(group => root.contains(group)).length,
          unchangedCardsRetained: originalRows.filter(card => root.contains(card)).length,
          unchangedCardsReplaced: originalRows.filter(card => !root.contains(card)).length,
        })));
      });
      observer.observe(root, { childList: true, subtree: true, characterData: true });
    });
  }, fixture.first);
  await seed.evaluate(async (id) => {
    const { createBatchStore } = await import('./store.js');
    await createBatchStore().updateBatch(id, batch => {
      batch.resources[0].resourceName = '单组进度已更新'; batch.resources[0].version++;
      batch.resources[0].validation = { status: 'valid', message: '本地合成扫描进度', checkedAt: new Date().toISOString() };
      return batch;
    });
    await chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id });
  }, fixture.id);
  const sample = await manager.evaluate(() => window.__updateSample);
  console.log('PERF_577 ' + JSON.stringify({ extension: comparisonRoot || 'workspace', firstPaintMs, ...sample }));
  const last = `.resource-group[data-group-id="${fixture.last}"]`; // 末尾仍在同一 DOM 页，必须能直接滚动并编辑。
  await manager.$eval(last, element => element.scrollIntoView({ block: 'center' }));
  assert.equal(await manager.$eval(last + ' input[name=name]', element => !element.disabled && element.getClientRects().length > 0), true);
  await manager.$eval(last + ' input[name=name]', element => {
    element.value = '末尾资源已编辑'; element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await manager.waitForFunction(async (id) => {
    const result = await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id });
    return result.batch.groups.at(-1).name === '末尾资源已编辑' && result.batch.resources.at(-1).name === '末尾资源已编辑';
  }, {}, fixture.id);
  await manager.select('#filter', 'failed');
  await manager.waitForFunction(() => document.querySelectorAll('.resource-group').length === 0);
  await manager.select('#filter', 'all');
  await manager.waitForFunction(count => document.querySelectorAll('.resource-card').length === count, {}, groupCount);
  assert.equal(await manager.$eval(last + ' input[name=name]', element => element.value), '末尾资源已编辑');
  assert.deepEqual(errors, []);
  assert.equal(sample.unchangedGroupsRetained, 576, '单组进度不得重建未变化的网页组');
  assert.equal(sample.unchangedCardsRetained, 576, '单组进度不得重建未变化的资源卡片');
  // 末组持续编辑时，首组的新进度仍应可见，且编辑节点与焦点不能丢失。
  await manager.$eval(last + ' input[name=name]', element => {
    element.focus(); window.__editingField = element;
    element.value = '末尾持续编辑'; element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await seed.evaluate(async (id) => {
    const { createBatchStore } = await import('./store.js');
    await createBatchStore().updateBatch(id, batch => {
      batch.resources[0].resourceName = '编辑期间新进度'; batch.resources[0].version++;
      return batch;
    });
    await chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id });
  }, fixture.id);
  await manager.waitForFunction(() => document.querySelector('.resource-name')?.textContent.includes('编辑期间新进度'));
  assert.equal(await manager.evaluate(() => document.activeElement === window.__editingField && window.__editingField.value === '末尾持续编辑'), true);
});
