import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { launchFixture } from '../chrome/helpers/batch-browser.js';

// 手动执行：node --test tests/manual/edge-scan-577.test.js；不加入默认全套。
// 最终解压包复验：设置 PERF_TEST_EXTENSION_DIR 为扩展目录，再执行相同命令。
const pageCount = 577; // 一个常驻活动来源页，加 576 个真正 discarded 的来源页。
const extensionDir = process.env.PERF_TEST_EXTENSION_DIR; // 留空时加载当前源码。

test('真实 Edge 577 标签仅扫描：进度完整、资源唯一、后台页归还休眠且不偷焦点', { timeout: 600000 }, async t => {
  let forbiddenRequests = 0; // 购买、保存或其他写操作必须始终为零。
  const env = await launchFixture(t, { edge: true, root: extensionDir ? resolve(extensionDir) : undefined,
    handleRequest(request, response) {
      if (request.method !== 'GET' || request.url.startsWith('/buy')) forbiddenRequests++;
      const index = /^\/source\/(\d+)/.exec(request.url)?.[1] || '0'; // 每个本机正文提供独立的虚构资源。
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>本机扫描 ${index}</title><article>https://pan.baidu.com/s/1Scan${index}</article>`);
    } });
  const target = await env.worker.evaluate(async baseUrl => {
    const window = await chrome.windows.create({ url: baseUrl + '/source/0', focused: true }); // 此活动来源也作为本机响应控制页。
    return { windowId: window.id, active: window.tabs[0].id, sourcePrefix: baseUrl + '/source/' };
  }, env.baseUrl);
  const controlTarget = await env.browser.waitForTarget(item => item.url() === env.baseUrl + '/source/0');
  const control = await controlTarget.page(); // 仅附着活动页，不给 576 个后台页建立调试会话。
  // 每次协议调用只创建八页；逐页等待导航后立即丢弃，创建期间也不累积驻留。
  for (let start = 1; start < pageCount; start += 8) {
    await env.worker.evaluate(async ({ baseUrl, windowId, start, count }) => {
      for (let index = start; index < Math.min(start + 8, count); index++) {
        const url = baseUrl + '/source/' + index;
        const tab = await chrome.tabs.create({ windowId, url, active: false });
        let loaded = false; // 没有完成导航不能假称建立了有效的休眠来源。
        for (let attempt = 0; attempt < 150; attempt++) {
          const current = await chrome.tabs.get(tab.id);
          if (current.url === url && current.status === 'complete') { loaded = true; break; }
          await new Promise(done => setTimeout(done, 20));
        }
        if (!loaded) throw new Error('本机来源导航未完成：' + index);
        const sleeping = await chrome.tabs.discard(tab.id);
        if (!sleeping.discarded) throw new Error('来源未进入真实休眠：' + index);
      }
    }, { baseUrl: env.baseUrl, windowId: target.windowId, start, count: pageCount });
  }
  const initial = await env.worker.evaluate(async windowId => {
    const tabs = await chrome.tabs.query({ windowId });
    return { count: tabs.length, discarded: tabs.filter(tab => tab.discarded).length };
  }, target.windowId);
  assert.deepEqual(initial, { count: 577, discarded: 576 });
  const manager = await env.browser.newPage(); // 正式管理页只操作本测试的独立来源窗口。
  await manager.goto(env.origin + '/batch/manager.html?windowId=' + target.windowId);
  await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  assert.equal(await manager.$eval('#restore-discarded', input => input.checked), true);
  await manager.click('#create-batch');
  await manager.waitForFunction(() => !document.querySelector('#scan').disabled);
  const batchId = new URL(manager.url()).searchParams.get('batchId'); // 从真实界面取得批次身份，不合成入库。
  assert.ok(batchId);
  const started = performance.now(); // 耗时仅供观察，不设脆弱的毫秒级门槛。
  await manager.click('#scan');
  await control.bringToFront();
  const samples = []; // 同时采样批次进度、真实驻留标签数及活动本机页响应。
  let result;
  while (performance.now() - started < 420000) {
    const probeStart = performance.now();
    await control.evaluate(() => document.title);
    const responseMs = performance.now() - probeStart;
    result = await manager.evaluate(async ({ batchId, target }) => {
      const response = await chrome.runtime.sendMessage({ type: 'batch.get', batchId });
      if (!response?.ok) throw new Error(response?.message || '批次读取失败');
      const tabs = (await chrome.tabs.query({ windowId: target.windowId })).filter(tab => tab.url?.startsWith(target.sourcePrefix)); // 排除工作台自身。
      return { status: response.batch.status, done: response.summary.pages.done,
        resources: response.batch.resources.length, awake: tabs.filter(tab => !tab.discarded).length,
        active: tabs.find(tab => tab.active)?.id };
    }, { batchId, target });
    samples.push({ ...result, responseMs });
    if (result.status === 'completed') break;
    await new Promise(done => setTimeout(done, 1000));
  }
  console.log('PERF_SCAN_577 ' + JSON.stringify({ extension: extensionDir || 'workspace',
    scanMs: performance.now() - started, sampleCount: samples.length,
    peakAwake: Math.max(...samples.map(sample => sample.awake)),
    maxControlResponseMs: Math.max(...samples.map(sample => sample.responseMs)), final: result }));
  assert.equal(result.status, 'completed', '七分钟内应完成本机简单页面扫描');
  assert.equal(result.done, 577);
  assert.equal(result.resources, 577);
  assert.ok(samples.some(sample => sample.done > 0 && sample.done < pageCount), '运行中应有可读进度');
  assert.ok(samples.every(sample => sample.active === target.active), '扫描不能激活其他来源标签');
  assert.ok(samples.every(sample => sample.awake <= 9), '默认两路扫描不能线性唤醒并留下数百个驻留页');
  const final = await manager.evaluate(async ({ batchId, windowId, sourcePrefix }) => ({
    batch: (await chrome.runtime.sendMessage({ type: 'batch.get', batchId })).batch,
    tabs: (await chrome.tabs.query({ windowId })).filter(tab => tab.url?.startsWith(sourcePrefix)),
  }), { batchId, windowId: target.windowId, sourcePrefix: target.sourcePrefix });
  assert.equal(final.batch.mode, 'scan');
  assert.equal(final.batch.pages.length, 577);
  assert.ok(final.batch.pages.every(page => page.status === 'done'), JSON.stringify(final.batch.pages.filter(page => page.status !== 'done')));
  assert.equal(new Set(final.batch.resources.map(row => row.url)).size, 577);
  assert.ok(final.batch.resources.every(row => !['local_saved', 'cloud_saved', 'saving'].includes(row.status)), '仅扫描不得保存');
  assert.equal(final.tabs.length, 577, '扫描不能另开来源标签');
  const sleepingSources = new Set(final.batch.pages.filter(page => page.originallyDiscarded).map(page => page.url)); // 换号后仍按原网址验证身份。
  assert.equal(sleepingSources.size, 576);
  assert.equal(final.tabs.filter(tab => sleepingSources.has(tab.url) && tab.discarded).length, 576);
  assert.equal(final.tabs.find(tab => tab.active)?.id, target.active);
  await manager.bringToFront();
  await manager.waitForFunction(() => document.querySelector('#summary .metric strong')?.textContent === '577/577', { timeout: 15000 });
  assert.equal(forbiddenRequests, 0);
  // launchFixture 的 after 钩子关闭本测试浏览器、全部标签、本机端口及隔离配置目录。
});
