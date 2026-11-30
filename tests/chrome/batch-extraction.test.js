import test from 'node:test';
import assert from 'node:assert/strict';

// 通过正式内容脚本入口取结果，防止仅修复面板而遗漏批量扫描。
async function extractFromTab(env, page) {
  return env.worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'batch.extract', token: 'scope-regression' });
    if (!response?.ok || !response.extraction) throw new Error('提取入口没有返回结果');
    return response.extraction;
  }, page.url());
}

// 夹具复现真实页面的“最近评论”栏；使用虚构地址，不把用户资源写进测试仓库。
const recentComments = `<aside><h2>最近评论</h2><ul>
  <li><div class="nex_hcom_mid"><p>https://mypikpak.com/s/sidebar-one</p></div></li>
  <li><div class="nex_hcom_mid"><p>https://mypikpak.com/s/sidebar-two</p></div></li>
  <li><div class="nex_hcom_mid"><p>https://mypikpak.com/s/sidebar-three</p></div></li>
  <li><div class="nex_hcom_mid"><p>https://mypikpak.com/s/sidebar-four</p></div></li>
  </ul><p>解压密码：sidebar-noise</p><a href="https://mypikpak.com/s/sidebar-anchor">推荐下载</a></aside>`;

test('批量及本地暂存只提取正文网盘链接，不混入最近评论的四条地址', { timeout: 60000 }, async (t) => {
  const { launchFixture } = await import('./helpers/batch-browser.js');
  const env = await launchFixture(t, { panelDomains: ['127.0.0.1'], html: `<!doctype html><title>正文范围回归</title>${recentComments}
    <div id="post_100"><div class="pcb"><div class="t_f" id="postmessage_100">正文说明
      <p>magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567</p></div>
      <div class="jnpar-pansell-wrap"><a href="/out.php?url=https%3A%2F%2Fmypikpak.com%2Fs%2Freal-post-resource">点击下载</a> 提取码：a1b2
        <p>解压密码：post-zip</p></div>
      <div hidden><a href="https://mypikpak.com/s/hidden-download">隐藏下载</a></div>
    </div></div><div id="post_101"><div class="pcb"><div class="t_f" id="postmessage_101">
      https://mypikpak.com/s/reply-resource <a href="https://pan.baidu.com/s/1reply">回复下载</a>
      <p>magnet:?xt=urn:btih:1111111111111111111111111111111111111111</p></div></div></div>
    <div hidden><article>https://mypikpak.com/s/hidden-article</article></div>
    <p>magnet:?xt=urn:btih:2222222222222222222222222222222222222222</p>` });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl + '/thread-100-1-1.html');
  await page.waitForSelector('#netdisk-saver-host');
  await page.click('pierce/#ns-launcher');
  const result = await extractFromTab(env, page);
  assert.deepEqual(result.links.map(({ url, pwd }) => ({ url, pwd })), [
    { url: 'https://mypikpak.com/s/real-post-resource', pwd: 'a1b2' },
  ]);
  assert.equal(result.archivePwd, 'post-zip');
  assert.deepEqual(result.magnets, ['magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567']);
  const panel = await page.evaluate(() => {
    const shadow = document.querySelector('#netdisk-saver-host').shadowRoot; // 操作真正的单页面板。
    shadow.getElementById('ns-stage-local').click();
    return { links: shadow.getElementById('ns-otherlinks').value, archivePwd: shadow.getElementById('ns-respwd').value };
  });
  assert.deepEqual(panel.links.split('\n'), [
    'https://mypikpak.com/s/real-post-resource?pwd=a1b2',
    'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
  ]);
  assert.equal(panel.archivePwd, 'post-zip');
});

test('有正文但尚无下载链接时，不回退到侧栏推荐链接', { timeout: 60000 }, async (t) => {
  const { launchFixture } = await import('./helpers/batch-browser.js');
  const env = await launchFixture(t, { panelDomains: ['127.0.0.1'], html: `<!doctype html><title>待购买页面</title>${recentComments}
    <article><p>资源待解锁，正文没有链接</p>
      <a class="jnpar-buybtn" href="jnpar_pansell-pay.html?tid=123" onclick="window.bought=true;return false">点击购买</a></article>` });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl);
  await page.waitForSelector('#netdisk-saver-host');
  await page.click('pierce/#ns-launcher');
  const result = await extractFromTab(env, page);
  assert.deepEqual(result.links, []);
  assert.equal(result.archivePwd, '');
  assert.equal(result.purchaseRequired, true);
  const rows = await page.evaluate(() => {
    const shadow = document.querySelector('#netdisk-saver-host').shadowRoot;
    shadow.getElementById('ns-pagelinks').click();
    return [...shadow.querySelectorAll('.ns-link-input')].map(input => input.value).filter(Boolean);
  });
  assert.deepEqual(rows, []);
  assert.equal(await page.evaluate(() => !!window.bought), false);
});

test('普通页面只读取 main 正文内的文本和下载按钮，排除内嵌评论', { timeout: 60000 }, async (t) => {
  const { launchFixture } = await import('./helpers/batch-browser.js');
  const env = await launchFixture(t, { html: '<!doctype html><title>普通下载页</title><main><p>https://pan.baidu.com/s/1bodyText 提取码：ab12</p><a href="https://pan.xunlei.com/s/body-button?pwd=cd34">点击下载</a><section id="comments">https://mypikpak.com/s/comment</section></main><aside>https://mypikpak.com/s/sidebar</aside><footer><a href="https://mypikpak.com/s/footer">底部推荐</a></footer>' });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl);
  const result = await extractFromTab(env, page);
  assert.deepEqual(result.links.map(({ url, pwd }) => ({ url, pwd })), [
    { url: 'https://pan.baidu.com/s/1bodyText', pwd: 'ab12' },
    { url: 'https://pan.xunlei.com/s/body-button', pwd: 'cd34' },
  ]);
});

test('无法确定正文范围时不自动扫描整页', { timeout: 60000 }, async (t) => {
  const { launchFixture } = await import('./helpers/batch-browser.js');
  const env = await launchFixture(t, { html: '<!doctype html><title>未知布局</title><div>https://mypikpak.com/s/unknown-region</div><a href="magnet:?xt=urn:btih:1111111111111111111111111111111111111111">未知区域下载</a>' });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl);
  const result = await extractFromTab(env, page);
  assert.deepEqual(result.links, []);
  assert.deepEqual(result.magnets, []);
});

// 缺少共享提取入口、误点击购买或未过滤噪声都会使此真实浏览器测试失败。
test('单页和批量共用提取器，购买入口只检测而不点击', { timeout: 60000 }, async (t) => {
  const { launchFixture } = await import('./helpers/batch-browser.js');
  const env = await launchFixture(t, { html: '<!doctype html><title>测试资源</title><div class="t_f">https://pan.baidu.com/s/1Example<span hidden>NOISE</span> 提取码: abcd<p>解压密码: zip123</p></div><a class="jnpar-buybtn" href="jnpar_pansell-pay.html?tid=123" onclick="window.bought=true;return false">点击购买</a>' });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl + '/thread-123-1-1.html');
  const result = await env.worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'batch.extract', token: 'test' });
    return response.extraction;
  }, page.url());
  assert.ok(result, '必须有正式共享提取器');
  assert.equal(result.links.length, 1);
  assert.equal(result.links[0].pwd, 'abcd');
  assert.equal(result.archivePwd, 'zip123');
  assert.equal(result.purchaseRequired, true);
  assert.equal(await page.evaluate(() => !!window.bought), false);
});

test('真实丢弃标签唤醒后等待新文档，不能接收重载前的脚本响应', { timeout: 45000 }, async (t) => {
  const { launchFixture } = await import('./helpers/batch-browser.js'); const env = await launchFixture(t);
  const manager = await env.browser.newPage(); await manager.goto(env.origin + '/batch/manager.html'); await manager.waitForFunction(() => !document.querySelector('#create-batch').disabled);
  const ids = await env.worker.evaluate(async (url) => {
    const tab = await chrome.tabs.create({ url, active: false });
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if ((await chrome.tabs.sendMessage(tab.id, { type: 'batch.ping' }))?.ok) break; } catch { /* 等脚本注入。 */ }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const discarded = await chrome.tabs.discard(tab.id); return { tabId: discarded.id, windowId: discarded.windowId };
  }, env.baseUrl);
  const { batchId, pageId } = await manager.evaluate(async ({ windowId, tabId }) => {
    const created = await chrome.runtime.sendMessage({ type: 'batch.create', windowId });
    await chrome.runtime.sendMessage({ type: 'batch.command', batchId: created.batch.id, command: 'start', mode: 'scan' });
    return { batchId: created.batch.id, pageId: created.batch.pages.find(page => page.tabId === tabId).id };
  }, ids);
  let result;
  for (let attempt = 0; attempt < 350; attempt++) {
    const response = await manager.evaluate((batchId) => chrome.runtime.sendMessage({ type: 'batch.get', batchId }), batchId);
    result = response.batch.pages.find((page) => page.id === pageId); // 归还休眠时浏览器可再次换号，逻辑页身份必须保持不变。
    if (attempt === 20) console.log('丢弃恢复诊断:', await env.worker.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id); const ping = await chrome.tabs.sendMessage(id, { type: 'batch.ping' }).catch((error) => ({ error: error.message }));
      return { status: tab.status, discarded: tab.discarded, url: tab.url, ping };
    }, result.tabId));
    if (response.batch.status === 'completed') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(result?.status, 'done', JSON.stringify(result));
  const returned = await manager.evaluate(id => chrome.tabs.get(id), result.tabId);
  assert.equal(returned.url, result.url);
  assert.equal(returned.discarded, true, '换号之后仍归还原有休眠状态');
});

for (const edge of [true, false]) test((edge ? 'Edge' : 'Chrome') + ' 建批后休眠或换号，原批次原位扫描且不新开标签', { timeout: 45000 }, async t => {
  const { launchFixture } = await import('./helpers/batch-browser.js');
  const env = await launchFixture(t, { edge, root: process.env.PURCHASE_TEST_EXTENSION_DIR, html: '<article>https://pan.baidu.com/s/1Rebind</article>' });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  const snapshot = await manager.evaluate(async base => {
    const { id: active, windowId } = await chrome.tabs.getCurrent(); // 工作台始终是前台标签。
    const urls = ['sleep', 'replace', 'close'].map(path => base + '/' + path);
    const tabs = [];
    for (const url of urls) tabs.push(await chrome.tabs.create({ windowId, url, active: false }));
    const created = await chrome.runtime.sendMessage({ type: 'batch.create', windowId, settings: { restoreDiscarded: true } });
    const pages = urls.map(url => created.batch.pages.find(page => page.url === url));
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await chrome.tabs.get(tabs[0].id)).url === urls[0]) break;
      await new Promise(resolve => setTimeout(resolve, 20)); // 导航已提交后才让浏览器休眠它。
    }
    await chrome.tabs.discard(tabs[0].id); // 务必先固定批次，再由真实浏览器丢弃。
    await chrome.tabs.remove([tabs[1].id, tabs[2].id]);
    const replacement = await chrome.tabs.create({ windowId, url: urls[1], active: false }); // 新编号必须已发布目标网址，才属于可找回的原帖。
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await chrome.tabs.get(replacement.id)).url === urls[1]) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if ((await chrome.tabs.get(replacement.id)).url !== urls[1]) throw new Error('换号标签尚未发布原帖网址');
    const count = (await chrome.tabs.query({ windowId })).length;
    await chrome.runtime.sendMessage({ type: 'batch.command', batchId: created.batch.id, command: 'start', mode: 'scan' });
    return { id: created.batch.id, pages, windowId, active, count };
  }, env.baseUrl);
  await manager.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 30000 }, snapshot.id);
  const state = await manager.evaluate(async ({ id, windowId }) => ({
    batch: (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch,
    tabs: await chrome.tabs.query({ windowId }),
  }), snapshot);
  for (const old of snapshot.pages.slice(0, 2)) {
    const page = state.batch.pages.find(item => item.id === old.id);
    assert.equal(page.status, 'done', page.error);
    assert.equal(page.tabId, state.tabs.find(tab => tab.url === page.url).id);
    assert.ok(state.batch.resources.some(row => row.sources.some(s => s.pageId === old.id && s.tabId === page.tabId)));
  }
  assert.equal(state.batch.pages.find(page => page.id === snapshot.pages[2].id).scanIssue, 'tab_missing');
  assert.ok(state.tabs.find(tab => tab.url === snapshot.pages[0].url).discarded);
  assert.equal(state.tabs.length, snapshot.count);
  assert.equal(state.tabs.find(tab => tab.active).id, snapshot.active);
  // 恢复关闭的网页后直接再点“仅扫描”；旧组原位恢复，已扫描成功的两页不重跑。
  const closed = snapshot.pages[2];
  await manager.evaluate(async ({ snapshot, closed }) => {
    const restored = await chrome.tabs.create({ url: closed.url, windowId: snapshot.windowId, active: false }); // 只等导航提交，不等待扫描结果或页面 complete。
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await chrome.tabs.get(restored.id)).url === closed.url) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if ((await chrome.tabs.get(restored.id)).url !== closed.url) throw new Error('恢复标签尚未发布原帖网址');
    await chrome.runtime.sendMessage({ type: 'batch.command', batchId: snapshot.id, command: 'start', mode: 'scan' });
  }, { snapshot, closed });
  await manager.waitForFunction(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.status === 'completed', { timeout: 30000 }, snapshot.id);
  const retried = await manager.evaluate(async id => (await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id })).batch.pages, snapshot.id);
  for (const old of snapshot.pages) {
    const page = retried.find(item => item.id === old.id);
    assert.equal(page?.status, 'done', page?.error); // 重跑失败时显示原组原因，不输出网址或令牌。
  }
  assert.deepEqual(snapshot.pages.map(old => retried.find(page => page.id === old.id).attempts), [1, 1, 2]);
});
