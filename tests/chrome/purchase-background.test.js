import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 管理页与原帖同窗，保留浏览器后台限速，记录全程激活事件而非只检查最终页。
for (const { edge, needsFrame = false } of [{ edge: true }, { edge: false }, { edge: true, needsFrame: true }]) test(
  `${edge ? 'Edge' : 'Chrome'} 后台购买${needsFrame ? '等待渲染帧超时仅警告' : '唤醒休眠帖并提取'}，全程停留管理页`, { timeout: 120000 }, async t => {
  const submissions = []; // 本机实际收到的请求，不使用真实站点或登录状态。
  const trace = []; // 记录实际页面可见性与计时回调间隔，区分触发限速与普通慢响应。
  const env = await launchFixture(t, { edge, backgroundThrottling: true, root: process.env.PURCHASE_TEST_EXTENSION_DIR,
    handleRequest(req, res) {
      if (req.url.startsWith('/trace?')) { trace.push(JSON.parse(new URL(req.url,'http://local').searchParams.get('data'))); res.end('ok'); return; }
      if (req.url === '/dependency') {
        const timer = setTimeout(() => res.end('ready'), 6500); // 模拟站点依赖较慢，保证链长进入限速条件。
        res.on('close', () => clearTimeout(timer)); return;
      }
      if (req.method === 'POST') {
        let body = ''; // 仅保存测试帖子编号。
        req.on('data', part => { body += part; });
        req.on('end', () => {
          submissions.push(new URLSearchParams(body).get('tid'));
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"message":"购买成功"}');
        }); return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><title>后台购买测试</title><article>${submissions.length
        ? '<a href="https://pan.baidu.com/s/1background?pwd=ab12">下载</a>'
        : '<a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=801">点击购买</a>'}</article><script>
        document.querySelector('.jnpar-buybtn')?.addEventListener('click', event => {
          event.preventDefault(); let ready = false, ticks = [], start = Date.now();
          fetch('/dependency').then(() => { ready = true; });
          function checkDependency() {
            ticks.push(Date.now() - start);
            if (!ready) { setTimeout(checkDependency, 50); return; }
            fetch('/trace?data=' + encodeURIComponent(JSON.stringify({visibility:document.visibilityState,ticks})));
            const dialog = document.createElement('div'); dialog.id = 'fwin_content_jnpar_pay_win1';
            dialog.innerHTML = '<form id="jnpar_pay_win1form" method="post" action="/plugin.php?id=jnpar_pansell:pay"><input name="tid" value="801"><button type="submit" name="submit">购买</button></form>';
            document.body.append(dialog);
            dialog.querySelector('form').onsubmit = async submit => {
              submit.preventDefault(); const result = await (await fetch(submit.target.action, { method:'POST', body:new URLSearchParams(new FormData(submit.target)) })).json();
              dialog.insertAdjacentHTML('beforeend', '<div class="alert_info">' + result.message + '</div>');
            };
          }
          ${needsFrame ? 'requestAnimationFrame(checkDependency);' : 'checkDependency();'}
        });</script>`);
    } });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  const context = await manager.evaluate(async base => {
    const current = await chrome.tabs.getCurrent(); // 管理页就是购买目标窗口当前选中的标签。
    const tab = await chrome.tabs.create({ windowId: current.windowId, url: base + '/thread-801-1-1.html', active: false });
    for (let i = 0; i < 150; i++) {
      if ((await chrome.tabs.get(tab.id)).status === 'complete') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const sleeping = await chrome.tabs.discard(tab.id);
    return { windowId: current.windowId, activeId: current.id, tabId: sleeping.id, discarded: sleeping.discarded };
  }, env.baseUrl);
  assert.equal(context.discarded, true, '必须从真正被丢弃的原帖开始购买');
  await manager.bringToFront();
  // 不对原页建立 DevTools 会话，以免改变休眠或后台调度；只记录浏览器激活事件。
  await manager.evaluate(windowId => {
    window.purchaseActivations = [];
    chrome.tabs.onActivated.addListener(info => {
      if (info.windowId === windowId) window.purchaseActivations.push(info.tabId);
    });
  }, context.windowId);
  const created = await manager.evaluate(async value => {
    return chrome.runtime.sendMessage({ type: 'batch.create', windowId: value.windowId, settings: { delaySeconds: 0 } });
  }, context);
  const reply = await manager.evaluate(id => chrome.runtime.sendMessage({ type:'batch.command', batchId:id, command:'start', mode:'purchase', confirmPurchase:true }), created.batch.id);
  assert.equal(reply.ok, true, reply.message);
  let batch; // Node 端采样，避免管理页是否前台影响测试观察时限。
  const deadline = Date.now() + 95000;
  do {
    batch = await manager.evaluate(async id => (await chrome.runtime.sendMessage({ type:'batch.get', batchId:id })).batch, created.batch.id);
    if (batch.status === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  t.diagnostic(JSON.stringify({ status:batch.status, pages:batch.pages.map(p=>({status:p.status,purchase:p.purchase?.state,error:p.error})), submissions, trace }));
  const page = batch.pages.find(p => p.url === env.baseUrl + '/thread-801-1-1.html'); // 归还休眠时浏览器可能重新分配标签编号。
  assert.equal(batch.status, 'completed', page?.error);
  assert.deepEqual(await manager.evaluate(() => window.purchaseActivations), [], '购买任意阶段都不能自动切走管理页');
  if (needsFrame) {
    assert.deepEqual(submissions, [], '后台未生成确认控件时，不能为购买强行切页或提交');
    assert.equal(page.status, 'needs_attention');
    assert.match(page.error, /确认|窗口|过期/);
    assert.equal(batch.resources.length, 0);
  } else {
    assert.deepEqual(submissions, ['801'], '后台购买仅提交一次');
    assert.equal(page.status, 'done', page.error);
    assert.equal(batch.resources.length, 1);
    assert.equal(batch.resources[0].pwd, 'ab12');
    assert.equal(trace[0]?.visibility, 'hidden', '确认表单须在原帖仍处于后台时就绪');
  }
  const [active] = await manager.evaluate(id => chrome.tabs.query({ windowId:id, active:true }), context.windowId);
  assert.equal(active.id, context.activeId, '结果完成后仍停在原管理页');
});
