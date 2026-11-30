import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { launchFixture } from './helpers/batch-browser.js';

// 复刻单个表格弹窗。只保留合成字段，并用独立的点击、提交和服务端计数检查零支付。
function forum(tid, late) {
  return `<!doctype html><meta charset="utf-8"><title>原帖 ${tid}</title><a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=${tid}">点击购买</a><div id="append_parent"></div><script>
    window.counts = {opens: 0, confirms: 0, submits: 0};
    document.addEventListener('click', e => { if (e.target.closest('button[type=submit]')) counts.confirms++; });
    document.addEventListener('submit', () => counts.submits++);
    document.querySelector('a').onclick = e => {
      counts.opens++;
      document.getElementById('append_parent').innerHTML = '<div id="fwin_jnpar_pay_win1"><table><tbody><tr><td id="fwin_content_jnpar_pay_win1">加载中</td></tr></tbody></table></div>';
      setTimeout(() => document.querySelector('td').innerHTML = '<form method="post" id="jnpar_pay_win1form" action="plugin.php?id=jnpar_pansell:pay"><input type=hidden name=tid value="${tid}"><input type=hidden name=formhash value="DO_NOT_EXPORT_THIS"><button type=submit name=submit><strong>购买</strong></button></form>', ${late ? 16500 : 30});
    };
  </script>`;
}

for (const edge of [true, false]) test((edge ? 'Edge' : 'Chrome') + ' 从选定组检测一个延迟超过旧时限的表单、检查已有弹窗，两次均不付款且不触碰其他组', { timeout: 85000 }, async t => {
  let posts = 0; // 本机服务器直接统计提交，与界面文案无关。
  const env = await launchFixture(t, { edge, root: process.env.PROBE_TEST_EXTENSION_DIR, handleRequest(req, res) {
    if (req.method === 'POST') posts++;
    const tid = req.url.includes('202') ? '202' : '101';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(forum(tid, tid === '101'));
  } });
  const main = await env.browser.newPage(); await main.goto(env.origin + '/batch/manager.html');
  const { batchId, groupId, windowId } = await main.evaluate(async base => {
    const { windowId } = await chrome.tabs.getCurrent();
    for (const tid of ['101', '202']) await chrome.tabs.create({ windowId, url: base + '/thread-' + tid + '-1-1.html', active: false });
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.create', windowId });
    return { batchId: batch.id, groupId: batch.groups.find(g => g.url.includes('thread-101')).id, windowId };
  }, env.baseUrl);
  await main.goto(env.origin + '/batch/manager.html?batchId=' + batchId);
  const sel = '.resource-group[data-group-id="' + groupId + '"]'; // 只从选定组的真实按钮发起。
  await main.waitForSelector(sel);
  assert.ok(await main.$(sel + ' .probe-dialog'), '网页组缺少只检测购买弹窗的入口');
  const pages = await env.browser.pages(), source = pages.find(p => p.url().includes('thread-101')), other = pages.find(p => p.url().includes('thread-202'));
  for (const p of [source, other]) await p.waitForFunction(() => !!window.counts);
  // 站点监听器负责呈现弹窗但不取消链接本身：诊断不能顺着 href 换走原帖。
  const snapshots = async () => main.evaluate(async id => (await chrome.runtime.sendMessage({type:'batch.get', batchId:id})).batch, batchId);
  const before = await snapshots(); const pageId = before.pages.find(p => p.url.includes('thread-101')).id;
  for (let run = 0; run < 2; run++) {
    await main.click(sel + ' .probe-dialog');
    if (!run) {
      // 原帖明确在后台，requestAnimationFrame 可能完全暂停；从测试端读取实际点击计数，不改变前台标签。
      const openedBy=Date.now()+8000;
      while(await source.evaluate(()=>window.counts.opens)===0 && Date.now()<openedBy) await delay(100);
      assert.equal(await source.evaluate(()=>window.counts.opens),1,await main.$eval('#message',el=>el.textContent));
      const repeat = await main.evaluate(async ({ batchId, pageId }) => Promise.all([
        chrome.runtime.sendMessage({ type:'batch.probeDialog', batchId, pageId }),
        chrome.runtime.sendMessage({ type:'batch.command', batchId, command:'start', mode:'purchase', confirmPurchase:true }),
      ]), { batchId, pageId });
      assert.ok(repeat.every(reply => !reply.ok && /检测/.test(reply.message)));
    }
    const until = Date.now() + 35000; let after;
    do { after = await snapshots(); if (after.logs.filter(l => l.stage === '弹窗检测' && l.pageId === pageId).length > run) break; await delay(200); } while (Date.now() < until);
    const item = after.pages.find(p => p.id === pageId);
    assert.equal(item.dialogProbe?.ready, true, item.dialogProbe?.text);
    assert.match(item.dialogProbe.text, run ? /已有弹窗/ : /打开入口一次/);
    if (!run) assert.ok(Number(item.dialogProbe.text.match(/表单 (\d+)ms/)?.[1]) > 15000, item.dialogProbe.text);
    assert.match(item.dialogProbe.text, /后台/); assert.doesNotMatch(item.dialogProbe.text, /DO_NOT_EXPORT_THIS|formhash/);
    assert.equal(after.status, before.status); assert.equal(item.purchase, undefined); assert.equal(item.status, before.pages.find(p => p.id === pageId).status);
    assert.deepEqual(await source.evaluate(() => window.counts), {opens:1, confirms:0, submits:0});
    assert.deepEqual(await other.evaluate(() => window.counts), {opens:0, confirms:0, submits:0});
    assert.equal(posts,0); await main.waitForFunction(s => !!document.querySelector(s + ' .probe-result')?.textContent, {}, sel);
  }
  assert.equal(await main.evaluate(async id => (await chrome.tabs.query({active:true,windowId:id}))[0].url === location.href, windowId), true);
});

for (const edge of [true, false]) test((edge ? 'Edge' : 'Chrome') + ' 旧窗口关闭后按点击时选定的窗口找回唯一原帖，不重绑、不提交', { timeout: 35000 }, async t => {
  let posts = 0; // 统计本机模拟站点实际收到的提交。
  const env = await launchFixture(t, { edge, root: process.env.PROBE_TEST_EXTENSION_DIR, handleRequest(req, res) {
    if (req.method === 'POST') posts++;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(forum('101', false));
  } });
  const main = await env.browser.newPage(), url = env.baseUrl + '/thread-101-1-1.html';
  await main.goto(env.origin + '/batch/manager.html');
  const oldId = await main.evaluate(async url => (await chrome.windows.create({ url, focused: false })).id, url);
  const sourceTarget = await env.browser.waitForTarget(target => target.type() === 'page' && target.url() === url);
  const source = await sourceTarget.page(); await source.waitForFunction(() => !!window.counts);
  const batch = await main.evaluate(async windowId => (await chrome.runtime.sendMessage({ type: 'batch.create', windowId })).batch, oldId);
  await main.goto(env.origin + '/batch/manager.html?batchId=' + batch.id);
  await main.waitForSelector('.resource-group .probe-dialog');
  // 组卡片已经渲染；移动唯一原帖会关闭旧窗口，工作台的窗口另放一个相同网址作对照。
  const selectedId = await main.evaluate(async ({ tabId, url }) => {
    const selected = await chrome.windows.create({ url: 'about:blank', focused: false });
    await chrome.tabs.move(tabId, { windowId: selected.id, index: -1 });
    await chrome.tabs.create({ windowId: (await chrome.tabs.getCurrent()).windowId, url, active: false });
    return selected.id;
  }, { tabId: batch.pages[0].tabId, url });
  const other = await (await env.browser.waitForTarget(target => target !== sourceTarget && target.type() === 'page' && target.url() === url)).page();
  await other.waitForFunction(() => !!window.counts);
  await main.click('#refresh-windows');
  await main.waitForFunction(id => [...document.querySelector('#window-select').options].some(option => Number(option.value) === id), {}, selectedId);
  await main.select('#window-select', String(selectedId));
  await main.click('.resource-group .probe-dialog');
  await main.waitForFunction(() => document.querySelector('.probe-result') || document.querySelector('#activity-log').textContent.includes('[弹窗检测]'), { timeout: 8000 });
  const saved = await main.evaluate(async batchId => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId })).batch, batch.id);
  assert.equal(saved.pages[0].dialogProbe?.ready, true, await main.$eval('#message', el => el.textContent));
  assert.match(saved.pages[0].dialogProbe.text, new RegExp('选定窗口 ' + selectedId));
  assert.deepEqual([saved.sourceWindowId, saved.pages[0].windowId, saved.pages[0].tabId, saved.pages[0].purchase],
    [oldId, oldId, batch.pages[0].tabId, undefined]);
  assert.deepEqual(await source.evaluate(() => window.counts), { opens: 1, confirms: 0, submits: 0 });
  assert.deepEqual(await other.evaluate(() => window.counts), { opens: 0, confirms: 0, submits: 0 });
  assert.equal(posts, 0);
});
