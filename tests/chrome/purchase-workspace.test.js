import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 生成与目标论坛购买控件相同的最小页面：入口、延迟弹窗、延迟启用确认按钮和刷新后的资源链接。
function forumHtml(tid, paid, nativePost) {
  const purchase = `<a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=${tid}">点击购买</a>`;
  const resource = `<a href="https://pan.baidu.com/s/1workspace${tid}?pwd=ab12">已解锁资源</a>`;
  return `<!doctype html><meta charset="utf-8"><title>工作区购买 ${tid}</title>
    <article class="t_f">${paid ? resource : purchase}</article>
    <script>
      // 模拟论坛的异步弹窗：入口先返回，再延迟补表单和启用最终按钮。
      document.querySelector('.jnpar-buybtn')?.addEventListener('click', () => {
        setTimeout(() => {
          const dialog = document.createElement('div');
          dialog.id = 'fwin_content_jnpar_pay_win1';
          dialog.innerHTML = '<div class="loading">正在读取购买确认…</div>';
          document.body.append(dialog);
          setTimeout(() => {
            dialog.innerHTML = '<form id="jnpar_pay_win1form" action="/plugin.php?id=jnpar_pansell:pay" method="post">' +
              '<input name="tid" value="${tid}"><button type="submit" name="submit" disabled>购买</button></form>';
            const button = dialog.querySelector('button[type="submit"]');
            setTimeout(() => { button.disabled = false; }, 180);
            if (!${nativePost}) dialog.querySelector('form').addEventListener('submit', async (submitEvent) => {
              submitEvent.preventDefault();
              const response = await fetch(submitEvent.target.action, {
                method: 'POST', body: new URLSearchParams(new FormData(submitEvent.target))
              });
              const result = await response.text();
              dialog.insertAdjacentHTML('beforeend', result);
            });
          }, 970);
        }, 120);
      });
    </script>`;
}

// 新旧浏览器均跑一遍，覆盖 Edge 扩展加载和 Chrome 扩展加载两条发布路径。
for (const edge of [true, false]) test(`${edge ? 'Edge' : 'Chrome'} 工作区换窗后唤醒休眠帖并只购买一次`, { timeout: 120000 }, async (t) => {
  const tid = '754724';
  const thread = `/thread-${tid}-1-154.html`;
  let paid = false;
  const submissions = [];
  const loads = [], navigations = []; // 记录刷新和意外沿入口 href 的导航，不仅核对前端的成功状态。
  const env = await launchFixture(t, {
    edge,
    root: process.env.PURCHASE_TEST_EXTENSION_DIR,
    handleRequest(request, response) {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/plugin.php') {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
          submissions.push(new URLSearchParams(body).get('tid'));
          paid = true;
          // 故意延迟回执，覆盖站点“点击后稍后才显示购买成功”的情况。
          setTimeout(() => {
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end('<div id="messagetext"><div class="alert_right">购买成功</div></div>');
          }, 450);
        });
        return;
      }
      if (url.pathname === thread) {
        loads.push({ paid, at: Date.now() });
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(forumHtml(tid, paid, edge));
        return;
      }
      if (url.pathname === '/jnpar_pansell-pay.html') navigations.push(url.pathname);
      response.writeHead(404).end();
    },
  });

  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  console.log('工作区 fixture: 管理页就绪', edge ? 'Edge' : 'Chrome');
  // 先在旧窗口建立批次并完成只读扫描，随后关闭旧窗口模拟用户更换工作区。
  const oldWindow = await env.worker.evaluate(async (url) => {
    const created = await chrome.windows.create({ url, focused: false });
    for (let i = 0; i < 100; i++) {
      const tabs = await chrome.tabs.query({ windowId: created.id });
      if (tabs[0]?.status === 'complete' && tabs[0].url === url) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { id: created.id, tabId: (await chrome.tabs.query({ windowId: created.id }))[0].id };
  }, env.baseUrl + thread);
  const created = await manager.evaluate(async (windowId) => chrome.runtime.sendMessage({
    type: 'batch.create', windowId, settings: { delaySeconds: 0, restoreDiscarded: true }
  }), oldWindow.id);
  assert.equal(created.ok, true);
  console.log('工作区 fixture: 旧窗口批次已建立');
  const batchId = created.batch.id;
  const scan = await manager.evaluate((id) => chrome.runtime.sendMessage({
    type: 'batch.command', batchId: id, command: 'start', mode: 'scan'
  }), batchId);
  assert.equal(scan.ok, true, scan.message);
  const scanned = await manager.waitForFunction(async (id) => {
    const value = (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch;
    return ['completed', 'paused'].includes(value.status) && !value.pages.some((page) => ['queued', 'loading'].includes(page.status));
  }, { timeout: 30000 }, batchId).then(() => manager.evaluate(async (id) => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, batchId));
  assert.equal(scanned.pages[0].purchaseRequired, true);
  console.log('工作区 fixture: 旧窗口扫描完成');
  assert.deepEqual(submissions, []);

  await env.worker.evaluate((windowId) => chrome.windows.remove(windowId), oldWindow.id);
  // 新窗口保留一个活动空白页，把同址帖子放到后台后真实丢弃，验证购买前按网址找回而非旧 tabId。
  const replacement = await env.worker.evaluate(async (url) => {
    const window = await chrome.windows.create({ url: 'about:blank', focused: false });
    const tab = await chrome.tabs.create({ windowId: window.id, url, active: false });
    for (let i = 0; i < 150; i++) {
      const current = await chrome.tabs.get(tab.id);
      if (current.status === 'complete' && current.url === url) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const sleeping = await chrome.tabs.discard(tab.id);
    return { windowId: window.id, tabId: sleeping.id, discarded: sleeping.discarded };
  }, env.baseUrl + thread);
  assert.equal(replacement.discarded, true, '测试必须使用真实 discarded 标签');
  console.log('工作区 fixture: 新窗口休眠标签已准备');
  assert.notEqual(replacement.tabId, oldWindow.tabId, '替换后的标签不能沿用旧编号');

  // 重新打开批次并明确选择新窗口，购买弹窗只确认本机模拟站点。
  await manager.goto(env.origin + '/batch/manager.html?batchId=' + encodeURIComponent(batchId) + '&windowId=' + replacement.windowId);
  await manager.waitForFunction((id) => [...document.querySelector('#window-select').options].some((option) => option.value === String(id)), {}, replacement.windowId);
  await manager.select('#window-select', String(replacement.windowId));
  await manager.waitForFunction(() => document.querySelector('#purchase') && !document.querySelector('#purchase').disabled);
  async function clickPurchase() {
    await manager.waitForFunction(() => !document.querySelector('#purchase').disabled, {polling: 70, timeout: 6000});
    const confirmed = new Promise((resolve, reject) => manager.once('dialog', async prompt => {
      try {
        assert.match(prompt.message(), /积分/);
        assert.ok(prompt.message().includes(String(replacement.windowId)));
        await prompt.accept(); resolve();
      } catch (error) { await prompt.dismiss().catch(() => {}); reject(error); }
    }));
    await Promise.all([confirmed, manager.locator('#purchase').click()]);
  }
  await clickPurchase();
  console.log('工作区 fixture: 购买确认已同意');

  let finished;
  try {
    await manager.waitForFunction(async (id) => {
      const value = (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch;
      const page = value.pages[0];
      return value.mode === 'purchase' && ['completed', 'paused'].includes(value.status);
    }, {polling: 100, timeout: 35000}, batchId);
    finished = await manager.evaluate(async (id) => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, batchId);
  } catch (error) {
    const state = await manager.evaluate(async (id) => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch, batchId);
    const fixturePages = (await env.browser.pages()).filter((page) => page.url().includes(thread));
    const dom = fixturePages.length ? await fixturePages[0].evaluate(() => [...document.querySelectorAll('#fwin_content_jnpar_pay_win1, #fwin_content_jnpar_pay_win1 form, #fwin_content_jnpar_pay_win1 button')].map((node) => ({ tag: node.tagName, text: node.textContent, action: node.action || '', disabled: node.disabled, tid: node.querySelector?.('[name="tid"]')?.value || '' }))) : [];
    console.log('购买工作区测试最终状态:', JSON.stringify({ status: state.status, mode: state.mode, page: state.pages[0], submissions, dom }));
    throw error;
  }
  assert.deepEqual(submissions, [tid], '一次批量购买只能产生一次 POST');
  assert.deepEqual(navigations, [], '只打开原帖内的弹窗，不跟随入口跳转');
  assert.ok(loads.some(item => item.paid), '已收到提交后要回到原帖重新提取');
  assert.equal(finished.status, 'completed', finished.pages[0].error);
  assert.ok(finished.pages[0].purchase?.submittedAt, '确认点击前已持久保存提交检查点');
  assert.equal(finished.purchaseWindowId, replacement.windowId);
  assert.equal(finished.sourceWindowId, oldWindow.id, '原窗口身份保留用于历史追溯');
  assert.equal(finished.pages[0].windowId, replacement.windowId);
  assert.notEqual(finished.pages[0].tabId, oldWindow.tabId, '购买不得回到已关闭的旧标签');
  assert.equal(finished.pages[0].purchase.state, 'done');
  assert.match(finished.resources[0].url, /workspace754724/);
  assert.equal(finished.resources[0].sources[0].tabId, finished.pages[0].tabId);

  // 再次确认同一批次只允许读取已完成页面，不得再次提交购买请求。
  await clickPurchase();
  await manager.waitForFunction(async ({batchId, revision}) => {
    const {batch} = await chrome.runtime.sendMessage({type:'batch.get', batchId});
    return batch.revision > revision && batch.status === 'completed';
  }, {polling: 100, timeout: 6000}, {batchId, revision: finished.revision});
  assert.deepEqual(submissions, [tid], '已完成的购买再次执行不得重复扣费');
  const tabs = await env.worker.evaluate((windowId) => chrome.tabs.query({ windowId }), replacement.windowId);
  const finalTab = tabs.find((tab) => tab.id === finished.pages[0].tabId);
  assert.equal(finalTab?.url, env.baseUrl + thread);
  assert.equal(finalTab?.discarded, true, '完成后应恢复原来的休眠状态');
});
