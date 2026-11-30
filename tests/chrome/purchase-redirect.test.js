import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 用本机站点复现 HAR 的四步：锁定正文、XML 确认框、普通表单提交、302 回到同址新文档。
// 不使用真实 HAR 载荷、账号或网盘请求；计数取自测试服务器实际收到的请求。
for (const [scenario, edge, loseReceipt, unlocked, delayedEntry = false] of [
  ['Edge 回报丢失仍从原帖识别 PikPak', true, true, true],
  ['Chrome 正常返回正文识别百度', false, false, true],
  ['Edge 有评论链接但楼主下载区仍锁定', true, false, false],
  ['Edge 唤醒后等待站点启用按钮，同一次解锁回报保存正文', true, false, true, true],
]) test(scenario, { timeout: 35000 }, async t => {
  const thread = '/thread-722-1-1.html'; // 本次唯一目标，两个样本只使用虚构的分享编号。
  const transactions = []; // 保留顺序以区别打开确认框与最终提交，不记录表单内容。
  const env = await launchFixture(t, { edge, root: process.env.PURCHASE_TEST_EXTENSION_DIR, handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/jnpar_pansell-pay.html') {
      transactions.push('dialog'); res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end('<root><![CDATA[<form id="jnpar_pay_win1form" method="post" action="/plugin.php?id=jnpar_pansell:pay">' +
        '<input type="hidden" name="tid" value="722"><div class="alert_info">确定购买？</div>' +
        '<button name="submit" type="submit" value="true"><strong>购买</strong></button></form>]]></root>'); return;
    }
    if (url.pathname === '/plugin.php' && req.method === 'POST') {
      let fields = ''; req.on('data', chunk => { fields += chunk; });
      req.on('end', () => {
        const body = new URLSearchParams(fields);
        transactions.push(body.get('tid') === '722' && body.get('submit') === 'true' ? 'submit' : 'wrong-submit');
        res.writeHead(302, { Location: thread }); res.end();
      }); return;
    }
    if (url.pathname !== thread) { res.writeHead(404); res.end(); return; }
    const returned = transactions.includes('submit'); // 模拟服务端在同一原帖返回购买后的正文，不显示成功弹窗。
    if (returned) transactions.push('return');
    const link = edge ? 'https://mypikpak.com/s/VPfixture722' : 'https://pan.baidu.com/s/1fixture722';
    const guarded = delayedEntry ? ' onclick="if (!window.__cfRLUnblockHandlers) return false; openDialog(this);return false;"' : '';
    const box = !returned ? '<a class="jnpar-buybtn"' + guarded + ' href="/jnpar_pansell-pay.html?tid=722">【点击购买】</a>购买后可查看'
      : unlocked ? '<a href="' + link + '">点击下载</a>' : '购买后可查看';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><title>本机测试帖</title>${returned && loseReceipt ? '<script>sessionStorage.removeItem("netdisk-saver:purchase-fill")</script>' : ''}
      <div id="postlist"><div id="post_722"><div class="pcb"><div id="postmessage_722">楼主正文</div>
      <div class="jnpar-pansell-wrap">${box}</div></div></div>
      <div id="post_723" class="otherfloor"><div class="pcb"><a href="https://pan.baidu.com/s/1reply722">评论推荐</a></div></div></div>
      <script>async function openDialog(entry) {
        const xml = await (await fetch(entry.href)).text();
        const dialog = document.createElement('div'); dialog.id = 'fwin_content_jnpar_pay_win1';
        dialog.innerHTML = new DOMParser().parseFromString(xml, 'text/xml').documentElement.textContent;
        document.body.append(dialog);
      }
      if (${delayedEntry}) setTimeout(() => {
        window.__cfRLUnblockHandlers = true; document.dispatchEvent(new Event('DOMContentLoaded'));
      }, 1700);
      else document.querySelector('.jnpar-buybtn')?.addEventListener('click', event => { event.preventDefault(); openDialog(event.currentTarget); });
      </script>`);
  } });
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html');
  const context = await manager.evaluate(async url => {
    const active = await chrome.tabs.getCurrent();
    const tab = await chrome.tabs.create({ windowId: active.windowId, url, active: false });
    for (let i = 0; i < 100 && (await chrome.tabs.get(tab.id)).status !== 'complete'; i++) await new Promise(r => setTimeout(r, 30));
    const sleeping = await chrome.tabs.discard(tab.id);
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.create', windowId: active.windowId, settings: { delaySeconds: 0 } });
    return { id: batch.id, activeId: active.id, windowId: active.windowId, discarded: sleeping.discarded };
  }, env.baseUrl + thread);
  assert.ok(context.discarded, '从休眠原帖开始');
  const start = () => manager.evaluate(id => chrome.runtime.sendMessage({ type: 'batch.command', batchId: id, command: 'start', mode: 'purchase', confirmPurchase: true }), context.id);
  const get = () => manager.evaluate(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, context.id);
  assert.equal((await start()).ok, true);
  const deadline = Date.now() + 14000; // 正常重定向无需等待 90 秒购买总超时。
  let batch;
  do {
    batch = await get(); if (batch.status === 'completed') break;
    await new Promise(done => setTimeout(done, 100));
  } while (Date.now() < deadline);
  assert.deepEqual(transactions.slice(0, 3), ['dialog', 'submit', 'return']);
  assert.ok(transactions.slice(3).every(step => step === 'return'), '允许浏览器重读原帖，禁止重复开窗或提交');
  const page = batch.pages.find(item => item.url === env.baseUrl + thread);
  assert.equal(batch.status, 'completed', '同址返回后的正文应在本组内得到核对');
  assert.ok(page.purchase.submittedAt);
  if (delayedEntry) assert.ok(page.purchase.extractedAt, '已解锁和资源入组必须来自同一笔回报');
  assert.equal(page.purchase.state, unlocked ? 'done' : 'unknown', page.error);
  assert.equal(page.status, unlocked ? 'done' : 'needs_attention');
  assert.deepEqual(batch.resources.map(item => item.platform), unlocked ? [edge ? 'pikpak' : 'baidu'] : []);
  const [active] = await manager.evaluate(windowId => chrome.tabs.query({ windowId, active: true }), context.windowId);
  assert.equal(active.id, context.activeId);
  assert.equal((await start()).ok, true); // 明确再点批量购买也不能对已有授权重复提交。
  await manager.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 5000 }, context.id);
  assert.equal(transactions.filter(value => value === 'submit').length, 1);
});
