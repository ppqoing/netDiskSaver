import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';

const comparisonRoot = process.env.PERF_TEST_EXTENSION_DIR; // 同一真实滚轮驱动可测任意解压包。

// 只写合成来源和资源，不创建577个网页，也不调用线上接口。
async function seedBatch(page, oneGroup) {
  return page.evaluate(async (oneGroup) => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const own = await chrome.tabs.getCurrent();
    let batch = createBatch({ id: oneGroup ? 'scroll-one-group' : 'scroll-577-groups', windowId: own.windowId,
      tabs: Array.from({ length: oneGroup ? 1 : 577 }, (_, index) => ({ id: 800000 + index,
        url: 'http://127.0.0.1/scroll-source/' + index, title: '滚动资源组 ' + index })) });
    batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, title: batch.pages[0].title,
      links: [{ url: 'https://pan.baidu.com/s/1ScrollTemplate' }] });
    const template = batch.resources[0]; // 正式模型负责生成完整资源结构。
    batch.resources = Array.from({ length: 577 }, (_, index) => {
      const group = batch.groups[oneGroup ? 0 : index], source = batch.pages[oneGroup ? 0 : index];
      return { ...structuredClone(template), id: 'scroll-row-' + index, groupId: group.id,
        name: group.name, dirPath: group.dirPath, key: 'https://pan.baidu.com/s/1Scroll' + index,
        url: 'https://pan.baidu.com/s/1Scroll' + index,
        sources: [{ pageId: source.id, tabId: source.tabId, url: source.url, title: source.title }] };
    });
    for (const page of batch.pages) { page.status = 'done'; page.purchaseRequired = false; }
    batch.status = 'completed';
    await createBatchStore().putBatch(batch);
    return { id: batch.id, first: batch.groups[0].id, last: batch.groups.at(-1).id };
  }, oneGroup);
}

// 等两帧让真实滚轮输入完成合成与绘制；帧时间只作观测，不作通过条件。
async function paint(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

// 采样仅保存帧间隔，不在逐帧循环中查询所有卡片的布局。
async function scrollRound(page, seed, batchId, direction) {
  await page.evaluate(() => {
    window.__scrollFrames = []; window.__scrollSampling = true;
    let previous;
    function sample(now) {
      if (previous !== undefined) window.__scrollFrames.push(now - previous);
      previous = now;
      if (window.__scrollSampling) requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  });
  await page.mouse.move(1000, 550); // 指针位于正文空白，避免滚动日志或下拉列表。
  const start = await page.evaluate(() => ({ y: scrollY, height: innerHeight, total: document.scrollingElement.scrollHeight }));
  for (let step = 0; step < 120; step++) {
    await page.mouse.wheel({ deltaY: direction * Math.max(800, start.total / 95) });
    if (step === 25) {
      await seed.evaluate(async ({ id, direction }) => {
        const { createBatchStore } = await import('./store.js');
        await createBatchStore().updateBatch(id, batch => {
          batch.resources[0].resourceName = '滚动中进度' + direction;
          batch.resources[0].version++;
          return batch;
        });
        await chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id });
      }, { id: batchId, direction });
    }
    await paint(page);
  }
  return page.evaluate(() => {
    window.__scrollSampling = false;
    const frames = window.__scrollFrames.slice().sort((a, b) => a - b); // 分位数统计与逐帧测量分离。
    return { frames: frames.length, p95Ms: frames[Math.ceil(frames.length * .95) - 1],
      maxMs: frames.at(-1), over50ms: frames.filter(ms => ms > 50).length,
      endY: scrollY, viewportHeight: innerHeight, documentHeight: document.scrollingElement.scrollHeight };
  });
}

for (const oneGroup of [false, true]) {
  test('Edge 真实上下滚动：' + (oneGroup ? '1组577条资源' : '577组每组1条资源'), { timeout: 120000 }, async (t) => {
    const env = await launchFixture(t, { edge: true, root: comparisonRoot ? resolve(comparisonRoot) : undefined });
    const seed = await env.browser.newPage(); // 入库页不访问管理页私有变量。
    await seed.goto(env.origin + '/batch/manager.html');
    const fixture = await seedBatch(seed, oneGroup);
    const page = await env.browser.newPage();
    const errors = []; // 滚动过程的页面异常必须暴露。
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(env.origin + '/batch/manager.html?batchId=' + fixture.id);
    await page.waitForFunction(() => document.querySelectorAll('.resource-card').length === 577);
    await paint(page);
    const down = await scrollRound(page, seed, fixture.id, 1);
    // 最后一条必须能进入视口，不能只检查屏外DOM存在。
    const last = '.resource-card[data-resource-id="scroll-row-576"] input[name=pwd]';
    await page.$eval(last, input => input.scrollIntoView({ block: 'center' }));
    await paint(page);
    const bottom = await page.$eval(last, input => {
      const box = input.getBoundingClientRect();
      return { visible: box.top >= 0 && box.bottom <= innerHeight, enabled: !input.disabled };
    });
    assert.deepEqual(bottom, { visible: true, enabled: true });
    await page.click(last); await page.keyboard.type('9876');
    await page.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.resources.at(-1).pwd === '9876', {}, fixture.id);
    await page.$eval(last, input => input.blur());
    const up = await scrollRound(page, seed, fixture.id, -1);
    await page.waitForFunction(() => scrollY === 0);
    await page.waitForFunction(() => document.querySelector('.resource-name')?.textContent.includes('滚动中进度-1'));
    const top = await page.$eval('h1', heading => { const box = heading.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; });
    assert.equal(top, true, '真实向上滚轮必须返回工作台顶部');
    assert.equal(await page.$$eval('.resource-card', cards => cards.length), 577);
    assert.deepEqual(errors, []);
    console.log('PERF_SCROLL ' + JSON.stringify({ extension: comparisonRoot || 'workspace', groups: oneGroup ? 1 : 577,
      resources: 577, viewport: { width: 1200, height: 800 }, down, up, bottomEditable: true, returnedToTop: top }));
  });
}
