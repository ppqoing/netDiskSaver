import test from 'node:test';
import assert from 'node:assert/strict';
const mod = await import('../batch/tab-scanner.js').catch(() => ({}));

// 外部观察时限只用于暴露永不完成的浏览器调用，结束后立即清除定时器。
async function observe(operation, timeoutMs = 1400) {
  let timer;
  try { return await Promise.race([operation, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]); }
  finally { clearTimeout(timer); }
}

for (const url of ['', 'about:blank']) for (const pending of ['', 'https://example.test/a']) {
  test('临时扫描等待初始地址 ' + (url || '空') + ' 和 pending ' + (pending || '空') + ' 提交原网址', async () => {
    const env = environment();
    const get = env.browser.tabs.get;
    let reads = 0;
    env.browser.tabs.get = async (...args) => ++reads <= 2
      ? { ...env.tab, url, pendingUrl: pending, status: 'loading' } : get(...args);
    const result = await mod.createTabScanner(env.browser).scanTab(
      { tabId: 1, windowId: 7, url: env.tab.url }, { token: '临时', temporarySource: true, timeoutMs: 1000 },
    );
    assert.equal(result.status, 'done', result.reason);
    assert.ok(reads >= 3);
    assert.equal(env.calls.some(([kind]) => ['query', 'reload'].includes(kind)), false);
  });
}

for (const patch of [{ url: 'https://example.test/other' }, { windowId: 8 }, { id: 2 },
  { url: 'about:blank', pendingUrl: 'https://example.test/other' }]) {
  test('临时扫描拒绝错误身份 ' + JSON.stringify(patch), async () => {
    const env = environment();
    env.browser.tabs.get = async () => ({ ...env.tab, ...patch });
    const result = await mod.createTabScanner(env.browser).scanTab(
      { tabId: 1, windowId: 7, url: env.tab.url }, { temporarySource: true, timeoutMs: 25 },
    );
    assert.equal(result.status, 'needs_attention');
    assert.deepEqual(env.calls, []);
  });
}

test('临时扫描初始空页未提交时按原期限停止，不修改标签', async () => {
  const env = environment();
  env.browser.tabs.get = async () => ({ ...env.tab, url: 'about:blank', status: 'loading' });
  const result = await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { temporarySource: true, timeoutMs: 25 },
  );
  assert.equal(result.scanIssue, 'scan_timeout');
  assert.deepEqual(env.calls, []);
});

test('临时扫描标签消失不接管同址标签，直接引导重新扫描此页', async () => {
  const env = environment();
  env.browser.tabs.get = async () => { throw new Error('No tab with id: 1.'); };
  const result = await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { temporarySource: true, manualRescan: true },
  );
  assert.equal(result.scanIssue, 'tab_missing');
  assert.match(result.reason, /重新扫描此页/);
  assert.doesNotMatch(result.reason, /打开原网页/);
  assert.deepEqual(env.calls, []);
});

test('已有标签初始空页仍直接拒绝，不使用临时页等待规则', async () => {
  const env = environment();
  env.browser.tabs.get = async () => ({ ...env.tab, url: 'about:blank', pendingUrl: env.tab.url });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url });
  assert.equal(result.status, 'needs_attention');
  assert.deepEqual(env.calls, []);
});

test('临时扫描提交前曾跳转异址，即使读回目标网址也拒绝并清除监听器', async () => {
  const env = environment();
  const listeners = new Set(); // 记录真实扫描器注册的监听，验证跳转事件与退出清理。
  env.browser.tabs.onUpdated = {
    addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener),
  };
  let reads = 0;
  env.browser.tabs.get = async () => {
    if (++reads === 1) return { ...env.tab, url: 'about:blank' };
    for (const listener of listeners) listener(1, { url: 'https://example.test/other' });
    return { ...env.tab };
  };
  const result = await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { temporarySource: true, timeoutMs: 1000 },
  );
  assert.equal(result.status, 'needs_attention');
  assert.deepEqual(env.calls, []);
  assert.equal(listeners.size, 0);
});

test('购买前检查即使误带临时标记也不接受初始空文档', async () => {
  const env = environment();
  env.browser.tabs.get = async () => ({ ...env.tab, url: 'about:blank', pendingUrl: env.tab.url });
  let handedOff = false;
  const result = await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { temporarySource: true, takeProtection: () => { handedOff = true; } },
  );
  assert.equal(result.status, 'needs_attention');
  assert.equal(handedOff, false);
  assert.deepEqual(env.calls, []);
});

test('恢复旧保护读取超时后立即结束，迟到响应不能再修改标签', async () => {
  const env = environment();
  let finishRead;
  env.browser.tabs.get = () => new Promise(resolve => { finishRead = resolve; });
  const result = await observe(mod.createTabScanner(env.browser).restoreProtection(
    { tabId: 1, windowId: 7, url: env.tab.url, originalAutoDiscardable: false },
  ));
  assert.notEqual(result, null, '旧批次恢复不能无限等待标签读取');
  finishRead({ ...env.tab });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(env.calls, []);
});

test('恢复旧保护写入无响应时仍在清理预算内结束', async () => {
  const env = environment();
  env.browser.tabs.update = () => new Promise(() => {});
  const result = await observe(mod.createTabScanner(env.browser).restoreProtection(
    { tabId: 1, windowId: 7, url: env.tab.url, originalAutoDiscardable: false },
  ));
  assert.notEqual(result, null, '旧批次恢复不能无限等待标签写入');
});

test('购买保护持久化不响应时仍结束且证明尚未提交', async () => {
  const env = environment({ purchaseRequired: true });
  const result = await observe(mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { token: '保护阻塞', timeoutMs: 25, onProtection: () => new Promise(() => {}) },
  ));
  assert.ok(result, '保护回调不能无限阻塞购买');
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.purchaseNotSent, true);
});

test('释放休眠标签阻塞时保留已完成的扫描结果', async () => {
  const env = environment({ discarded: true });
  env.browser.tabs.discard = () => new Promise(() => {});
  const result = await observe(mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { token: '清理阻塞', restoreDiscarded: true, timeoutMs: 25 },
  ));
  assert.ok(result, '释放标签不能无限阻塞已知结果');
  assert.equal(result.status, 'done');
});

test('购买消息携带上游绝对期限且不会重置预算', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  let received;
  env.browser.tabs.sendMessage = (id, message) => {
    if (message.type === 'batch.purchase') received = message;
    return send(id, message);
  };
  const deadlineAt = Date.now() + 30;
  const result = await observe(mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { token: '共享期限', deadlineAt, timeoutMs: 10000 },
  ));
  assert.ok(result, '上游期限必须约束整次购买');
  assert.equal(received.deadlineAt, deadlineAt);
  assert.equal(result.purchaseNotSent, false);
});

for (const discarded of [false, true]) for (const state of ['done', 'failed']) {
  test(`购买${discarded ? '休眠' : '已加载'}原帖${state === 'done' ? '成功' : '失败'}全程不切换管理页`, async () => {
    const env = environment({ purchaseRequired: true, discarded });
    const manager = { id: 9, windowId: 7, url: 'chrome-extension://test/batch/manager.html', active: true };
    const send = env.browser.tabs.sendMessage;
    let sent = 0; // 记录真实扫描器的购买派发次数，外部站点由浏览器边界模拟。
    env.browser.tabs.query = async () => [manager];
    env.browser.tabs.sendMessage = async (id, message) => {
      if (message.type === 'batch.purchase') sent++;
      const reply = await send(id, message);
      if (sent && message.type === 'batch.extract') reply.extraction.purchaseRequired = false;
      return reply;
    };
    const result = await mod.createTabScanner(env.browser).purchaseTab(
      { tabId: 1, windowId: 7, url: env.tab.url },
      { token: '后台购买', timeoutMs: 1000, readPurchase: async () => ({ state, message: '测试站点未完成购买' }) },
    );
    assert.equal(result.status, state === 'done' ? 'done' : 'needs_attention', result.reason);
    assert.equal(sent, 1, '购买指令只能发送一次');
    assert.deepEqual(env.calls.filter(([kind, , patch]) => kind === 'update' && 'active' in patch), [], '不能激活原帖或切回其他标签');
    assert.equal(env.calls.some(([kind]) => kind === 'reload'), discarded, '只在后台重载原本休眠的标签');
    assert.equal(env.tab.autoDiscardable, true, '完成后归还内存保护设置');
  });
}

test('不激活购买页也要二次握手，文档替换时不发送购买', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  let handshakes = 0, sent = 0; // 第二次握手模拟原帖在预检后刷新，旧许可不能跨文档使用。
  env.browser.tabs.sendMessage = async (id, message) => {
    if (message.type === 'batch.purchase') sent++;
    const reply = await send(id, message);
    if (message.type === 'batch.ping' && ++handshakes > 1) reply.instanceId = 'new-document';
    return reply;
  };
  const result = await mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { token: '后台身份复核', timeoutMs: 1000 },
  );
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.purchaseNotSent, true);
  assert.equal(sent, 0);
});

test('购买前第二次保护回调阻塞不发送购买', async () => {
  const env = environment({ purchaseRequired: true });
  let checks = 0, sent = 0;
  const send = env.browser.tabs.sendMessage;
  env.browser.tabs.sendMessage = (id, message) => {
    if (message.type === 'batch.purchase') sent++;
    return send(id, message);
  };
  const result = await observe(mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { timeoutMs: 25, onProtection: () => ++checks === 1 ? undefined : new Promise(() => {}) },
  ));
  assert.equal(result?.purchaseNotSent, true);
  assert.equal(sent, 0);
  assert.equal(env.tab.autoDiscardable, true);
});

test('上游期限已经过去时不触碰网页或发送购买', async () => {
  const env = environment({ purchaseRequired: true });
  const result = await mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { deadlineAt: Date.now() - 1 },
  );
  assert.equal(result.purchaseNotSent, true);
  assert.deepEqual(env.calls, []);
});

test('旧调用未提供绝对期限时仍向网页传递有限期限', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  let received;
  env.browser.tabs.sendMessage = (id, message) => {
    if (message.type === 'batch.purchase') received = message;
    return send(id, message);
  };
  const started = Date.now();
  await mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { timeoutMs: 25 },
  );
  assert.ok(Number.isFinite(received.deadlineAt));
  assert.ok(received.deadlineAt >= started && received.deadlineAt <= started + 30);
});

for (const stage of ['get', 'update']) test('购买成功后释放阶段 ' + stage + ' 阻塞不覆盖成功结果', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  let unlocked = false, releasing = false;
  env.browser.tabs.sendMessage = async (id, message) => {
    const reply = await send(id, message);
    if (unlocked && message.type === 'batch.extract') { reply.extraction.purchaseRequired = false; releasing = true; }
    return reply;
  };
  const operation = env.browser.tabs[stage];
  // 成功提取之后的 get 尚有一次身份复核，再下一次才是释放读取。
  let reads = 0;
  env.browser.tabs[stage] = (...args) => {
    if (releasing && (stage === 'update' || ++reads > 1)) return new Promise(() => {});
    return operation(...args);
  };
  const result = await observe(mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { timeoutMs: 50, readPurchase: async () => { unlocked = true; return { state: 'done' }; } },
  ), 2400);
  assert.equal(result?.status, 'done');
  assert.equal(result.extraction.purchaseRequired, false);
});

// 浏览器边界替身：允许测试真实扫描器的导航、重载和恢复逻辑。
function environment({ discarded = false, frozen = false, frozenPingHangs = false, missing = false, navigate = false, purchaseRequired = false, reloadStuck = false, reloadDocument = true } = {}) {
  const tab = { id: 1, windowId: 7, url: 'https://example.test/a', status: 'complete', discarded, frozen, autoDiscardable: true, active: false };
  let instanceId = 'doc-1';
  const calls = []; // 验证没有激活错误窗口或一次性重载所有标签。
  const listeners = new Set();
  const event = { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) };
  const browser = { windows: { async get() { return { id: 7, type: 'normal' }; } }, tabs: {
    onUpdated: event, onActivated: { addListener() {}, removeListener() {} },
    async query(options) { calls.push(['query', options]); return [structuredClone(tab)]; },
    async get() { return structuredClone(tab); },
    async update(id, patch) { calls.push(['update', id, patch]); Object.assign(tab, patch); return { ...tab }; },
    async reload() {
      calls.push(['reload']); tab.discarded = false; tab.frozen = false; missing = false; if (reloadDocument) instanceId = 'doc-2';
      tab.status = reloadStuck ? 'loading' : 'complete';
    },
    async discard() { calls.push(['discard']); },
    async sendMessage(id, message) {
      if (missing) throw new Error('无接收方');
      if (message.type === 'batch.ping' && frozenPingHangs && tab.frozen) return new Promise(() => {});
      if (message.type === 'batch.ping') return { ok: true, instanceId, url: tab.url };
      const oldUrl = tab.url;
      if (navigate) { tab.url += '?changed=1'; for (const fn of listeners) fn(1, { url: tab.url }, tab); }
      return { ok: true, token: message.token, instanceId, extraction: { url: oldUrl, links: [], magnets: [], purchaseRequired } };
    },
  } };
  return { browser, calls, tab };
}

test('快照只查询指定窗口，不使用当前焦点窗口', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment();
  await mod.createTabScanner(env.browser).snapshotWindow(7);
  assert.deepEqual(env.calls[0], ['query', { windowId: 7 }]);
});

// 模拟正文已可交互、图片仍在加载；购买前提取计时器不会回话，解锁后才返回完整正文。
function slowPurchasePage({ status = 'loading', proof = true, pending = false } = {}) {
  const env = environment(), messages = []; // 从浏览器边界记录外发行为，不替代扫描器。
  env.tab.status = status;
  if (pending) env.tab.pendingUrl = env.tab.url;
  let paid = false;
  env.browser.tabs.sendMessage = async (_id, msg) => {
    messages.push(msg.type);
    const identity = { instanceId: '本次文档', url: env.tab.url };
    if (msg.type === 'batch.ping') return { ...identity, readyState: 'interactive', preflightToken: proof ? msg.preflightToken : '过期身份' };
    if (msg.type === 'batch.purchase') { paid = true; env.tab.status = 'complete'; return { ok: true }; }
    if (!paid) return new Promise(() => {});
    return { ...identity, token: msg.token, extraction: { url: env.tab.url, links: ['已解锁资源'], purchaseRequired: false } };
  };
  const run = () => mod.createTabScanner(env.browser).purchaseTab({ tabId: 1, windowId: 7, url: env.tab.url },
    { token: '本次只读预检', timeoutMs: 60, readPurchase: () => ({ state: 'done' }) });
  return { ...env, messages, run };
}

for (const status of ['loading', 'complete']) test('已证实购买入口时不等无关资源或后台正文计时器：' + status, async () => {
  const env = slowPurchasePage({ status });
  const result = await env.run();
  assert.equal(result.status, 'done', result.reason);
  assert.deepEqual(result.extraction.links, ['已解锁资源']);
  assert.deepEqual(env.messages.filter(type => type !== 'batch.ping'), ['batch.purchase', 'batch.extract']);
});

test('解锁正文已入组时不再等第二份回报，也不重复提取或提交', async () => {
  const env = slowPurchasePage();
  const result = await mod.createTabScanner(env.browser).purchaseTab({tabId:1,windowId:7,url:env.tab.url},
    {token:'receipt',timeoutMs:220,readPurchase:()=>({state:'done',submittedAt:'已授权',requiresBox:true,extractedAt:'已入组'})});
  assert.equal(result.status,'done',result.reason);
  assert.equal(env.messages.filter(msg=>msg==='batch.purchase').length,1);
  assert.ok(!env.messages.includes('batch.purchaseEvidence') && !env.messages.includes('batch.extract'));
});

for (const [label, options] of [['旧回包', { proof: false }], ['同址正在导航', { pending: true }]]) {
  test(label + '不能让尚未加载完成的购买页被当作已就绪', async () => {
    const env = slowPurchasePage(options), result = await env.run();
    assert.equal(result.purchaseNotSent, true);
    assert.match(result.reason, /扫描超时.*(原帖|文档|入口|握手|加载)/);
    assert.ok(!env.messages.includes('batch.purchase'));
  });
}

test('提醒脚本先注册但尚无正文应答时继续握手，未核实前绝不提交购买', async () => {
  const env = slowPurchasePage(), original = env.browser.tabs.sendMessage;
  let probes = 0;
  env.browser.tabs.sendMessage = async (id, msg) => {
    if (msg.type === 'batch.ping' && ++probes === 1) return undefined;
    return original(id, msg);
  };
  const result = await mod.createTabScanner(env.browser).purchaseTab({ tabId: 1, windowId: 7, url: env.tab.url },
    { token: 'pending-script', timeoutMs: 1400, readPurchase: () => ({ state: 'done' }) });
  assert.equal(result.status, 'done', result.reason);
  assert.ok(probes > 1); assert.equal(env.messages.filter(m => m === 'batch.purchase').length, 1);
});

test('丢弃标签才自动重载，扫描完成恢复原来的内存保护设置', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment({ discarded: true, missing: true });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: 'one' });
  assert.equal(result.status, 'done');
  assert.equal(env.calls.filter(([kind]) => kind === 'reload').length, 1);
  assert.equal(env.tab.autoDiscardable, true);
  assert.equal(env.calls.some(([, , patch]) => patch?.active), false);
});

test('丢弃标签暂时没有实际 URL 时可用同址 pendingUrl 唤醒', async () => {
  const env = environment({ discarded: true, missing: true });
  const reload = env.browser.tabs.reload;
  env.tab.url = '';
  env.tab.pendingUrl = 'https://example.test/a';
  env.browser.tabs.reload = async (...args) => {
    await reload(...args);
    env.tab.url = 'https://example.test/a';
    delete env.tab.pendingUrl;
  };
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: 'https://example.test/a' }, { token: '空实际地址' });
  assert.equal(result.status, 'done', result.reason);
  assert.equal(env.calls.filter(([kind]) => kind === 'reload').length, 1);
});

test('冻结标签自动重载后等待新文档握手，不激活标签', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment({ frozen: true });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: '冻结' });
  assert.equal(result.status, 'done', result.reason);
  assert.equal(env.calls.filter(([kind]) => kind === 'reload').length, 1);
  assert.equal(result.instanceId, 'doc-2');
  assert.equal(env.calls.some(([, , patch]) => patch?.active), false);
});

test('冻结标签旧脚本不响应时短探测后仍能唤醒', async () => {
  const env = environment({ frozen: true, frozenPingHangs: true });
  const started = Date.now();
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: '冻结无响应', timeoutMs: 1000 });
  assert.equal(result.status, 'done', result.reason);
  assert.equal(env.calls.filter(([kind]) => kind === 'reload').length, 1);
  assert.ok(Date.now() - started < 700);
});

test('重载已接受但文档未就绪时在截止时间内停止，不向未就绪文档提取', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment({ frozen: true, reloadStuck: true });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: '未就绪', timeoutMs: 25 });
  assert.equal(result.status, 'needs_attention');
  assert.match(result.reason, /超时|加载/);
  assert.equal(env.calls.some(([kind]) => kind === 'batch.extract'), false);
  assert.equal(env.tab.autoDiscardable, true);
});

test('重载后仍是旧文档实例时不接受旧握手', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment({ frozen: true, reloadDocument: false });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: '旧文档', timeoutMs: 25 });
  assert.equal(result.status, 'needs_attention');
  assert.match(result.reason, /超时/);
  assert.equal(env.calls.some(([kind]) => kind === 'batch.extract'), false);
  assert.equal(env.tab.autoDiscardable, true);
});

test('已加载页面缺内容脚本时提示用户刷新，不自动丢失编辑', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment({ missing: true });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: 'one' });
  assert.equal(result.status, 'needs_attention');
  assert.equal(env.calls.some(([kind]) => kind === 'reload'), false);
  assert.equal(env.tab.autoDiscardable, true);
});

test('购买交接被暂停时仍恢复临时保护设置', async () => {
  const env = environment({ purchaseRequired: true });
  const result = await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { token: '暂停交接', takeProtection: async () => { throw new Error('扫描已暂停'); } },
  );
  assert.equal(result.status, 'needs_attention');
  assert.match(result.reason, /暂停/);
  assert.equal(env.tab.autoDiscardable, true);
});

test('提取期间导航使旧响应失效，异常也恢复临时设置', async () => {
  assert.equal(typeof mod.createTabScanner, 'function');
  const env = environment({ navigate: true });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: 'one' });
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.extraction, undefined);
  assert.equal(env.tab.autoDiscardable, true);
});

// 用浏览器实际采用的错误形式模拟编号被替换；查询同时提供干扰项，防止跨窗口或跨地址误绑。
function replacedTab({ stage = 'get', candidates } = {}) {
  const env = environment();
  const page = { tabId: 1, windowId: 7, url: env.tab.url }; // 批次固定的原始身份。
  const tabs = env.browser.tabs;
  const next = { ...env.tab, id: 12 };
  let removed = stage === 'get';
  tabs.query = async ({ windowId, active }) => {
    env.calls.push([active ? 'query-active' : 'query', windowId]);
    return active ? [{ ...env.tab, active: true }] : candidates?.(next) ?? [next];
  };
  tabs.get = async id => {
    if (id === page.tabId && removed) throw new Error('No tab with id: 1.');
    return { ...(id === page.tabId ? env.tab : next) };
  };
  const send = tabs.sendMessage;
  tabs.sendMessage = async (id, message) => {
    env.calls.push([message.type, id]);
    if (id === page.tabId && stage === message.type) {
      removed = true; throw new Error('No tab with id: 1.');
    }
    return send(id, message);
  };
  return { ...env, page };
}

test('手动重扫定位后标签又关闭，提示在组内重试而不引导重绑或启动整批', async () => {
  const env = replacedTab({ candidates: () => [] });
  const result = await mod.createTabScanner(env.browser).scanTab(env.page, { token: '只读', manualRescan: true });
  assert.equal(result.scanIssue, 'tab_missing');
  assert.match(result.reason, /重新扫描此页/);
  assert.doesNotMatch(result.reason, /仅扫描|重绑/);
});

for (const stage of ['get', 'batch.ping', 'batch.extract']) {
  test('编号在 ' + stage + ' 失效后，在原窗口接回唯一同址标签', async () => {
    const env = replacedTab({ stage });
    const result = await mod.createTabScanner(env.browser).scanTab(env.page, { token: '原扫描' });
    assert.equal(result.status, 'done', result.reason);
    assert.equal(result.tabId, 12);
    assert.equal(result.extraction.url, env.page.url);
    assert.deepEqual(env.calls.filter(([kind]) => kind === 'query'), [['query', 7]]);
    assert.equal(env.calls.filter(([kind, id]) => kind === 'batch.extract' && id === 12).length, 1);
  });
}

for (const [label, candidates, issue] of [
  ['关闭', () => [], 'tab_missing'],
  ['只在其他窗口存在', t => [{ ...t, windowId: 8 }], 'tab_missing'],
  ['正在跳往其他地址', t => [{ ...t, pendingUrl: t.url + '?other' }], 'tab_missing'],
  ['两个同址标签', t => [t, { ...t, id: 13 }], 'tab_ambiguous'],
]) test('失效标签' + label + '时不提取、不修改任何标签', async () => {
  const env = replacedTab({ candidates });
  const result = await mod.createTabScanner(env.browser).scanTab(env.page, { token: '只读' });
  assert.equal(result.status, 'needs_attention'); assert.equal(result.scanIssue, issue);
  assert.doesNotMatch(result.reason, /No tab with id/);
  assert.ok(!env.calls.some(([kind]) => ['update', 'reload', 'batch.extract', 'batch.ping'].includes(kind)));
});

test('原编号仍在却已换网页时，不向别的标签改派、不修改其内存设置', async () => {
  const env = environment();
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url + '?old' }, { token: '保留' });
  assert.equal(result.status, 'needs_attention');
  assert.equal(env.calls.length, 0);
});

test('扫描后重新丢弃又得到新编号，返回最终休眠标签的编号', async () => {
  const env = environment({ discarded: true });
  env.browser.tabs.discard = async () => ({ ...env.tab, id: 19, discarded: true });
  const result = await mod.createTabScanner(env.browser).scanTab({ tabId: 1, windowId: 7, url: env.tab.url }, { token: '完成', restoreDiscarded: true });
  assert.equal(result.status, 'done'); assert.equal(result.tabId, 19);
  assert.equal(result.extractedTabId, 1, '提取响应仍属于扫描时的标签，不能被重新休眠后的编号覆盖');
});

// 休眠恢复只针对本次唤醒的页面，不能覆盖浏览器或用户的保留决定。
for (const state of ['discarded', 'unloaded']) test('扫描后恢复原先 ' + state + ' 的标签', async () => {
  const env = environment({ discarded: state === 'discarded' });
  if (state === 'unloaded') env.tab.status = 'unloaded';
  const result = await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { restoreDiscarded: true },
  );
  assert.equal(result.status, 'done', result.reason);
  assert.equal(env.calls.filter(([kind]) => kind === 'discard').length, 1);
});

for (const [label, initial, after] of [
  ['原先禁止自动丢弃', { discarded: true, autoDiscardable: false }, {}],
  ['原先处于前台', { discarded: true, active: true }, { active: false }],
  ['原先只是冻结', { frozen: true }, {}],
  ['原先已加载可能含表单', {}, {}],
  ['扫描后开始播放', { discarded: true }, { audible: true }],
  ['扫描后同址待导航', { discarded: true }, { pendingUrl: 'https://example.test/a' }],
  ['扫描后已在导航', { discarded: true }, { status: 'loading' }],
]) test(label + '时不强制休眠', async () => {
  const env = environment(initial);
  Object.assign(env.tab, initial);
  const send = env.browser.tabs.sendMessage;
  env.browser.tabs.sendMessage = async (...args) => {
    const reply = await send(...args);
    if (args[1].type === 'batch.extract') Object.assign(env.tab, after);
    return reply;
  };
  await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { restoreDiscarded: true },
  );
  assert.equal(env.calls.filter(([kind]) => kind === 'discard').length, 0);
  assert.equal(env.tab.autoDiscardable, initial.autoDiscardable ?? true);
});

test('577 个休眠标签串行扫描后，已唤醒常驻数量不随扫描进度累积', async () => {
  const env = environment({ discarded: true });
  const tabStates = Array.from({ length: 577 }, (_, index) => ({ ...env.tab, id: index + 1, url: `https://example.test/${index}` })); // 独立页面状态。
  let peakAwake = 0;
  const countAwake = () => tabStates.filter(tab => !tab.discarded).length; // 统计扫描器实际产生的常驻页。
  env.browser.tabs.get = async id => ({ ...tabStates[id - 1] });
  env.browser.tabs.update = async (id, patch) => Object.assign(tabStates[id - 1], patch);
  env.browser.tabs.reload = async id => {
    Object.assign(tabStates[id - 1], { discarded: false, status: 'complete' });
    peakAwake = Math.max(peakAwake, countAwake());
  };
  env.browser.tabs.discard = async id => ({ ...Object.assign(tabStates[id - 1], { discarded: true }) });
  env.browser.tabs.sendMessage = async (id, message) => {
    const tab = tabStates[id - 1]; // 回包来自真实目标编号，不能串页。
    return { instanceId: `doc-${id}`, url: tab.url, token: message.token, extraction: { url: tab.url, links: [] } };
  };
  const scanner = mod.createTabScanner(env.browser);
  for (const tab of tabStates) {
    const result = await scanner.scanTab({ tabId: tab.id, windowId: tab.windowId, url: tab.url }, { restoreDiscarded: true });
    assert.equal(result.status, 'done', result.reason);
    assert.equal(countAwake(), 0);
  }
  assert.equal(peakAwake, 1);
});

for (const eventName of ['onActivated', 'onUpdated']) test('用户短暂交互后切走也不重新丢弃：' + eventName, async () => {
  const env = environment({ discarded: true });
  let notify; // 捕获真实扫描器注册的浏览器事件，不替换扫描流程。
  env.browser.tabs[eventName] = { addListener(listener) { notify = listener; }, removeListener() {} };
  const send = env.browser.tabs.sendMessage;
  env.browser.tabs.sendMessage = async (...args) => {
    const reply = await send(...args);
    if (args[1].type === 'batch.extract') {
      if (eventName === 'onActivated') notify({ tabId: 1, windowId: 7 });
      else notify(1, { status: 'loading' }, env.tab);
    }
    return reply;
  };
  await mod.createTabScanner(env.browser).scanTab(
    { tabId: 1, windowId: 7, url: env.tab.url }, { restoreDiscarded: true, token: '用户操作' },
  );
  assert.equal(env.calls.filter(([kind]) => kind === 'discard').length, 0);
});

for (const [label, candidates] of [
  ['没有匹配', () => []],
  ['仅其他窗口匹配', t => [{ ...t, windowId: 8 }]],
  ['候选正跳往其他网址', t => [{ ...t, pendingUrl: t.url + '?other' }]],
  ['多个同址候选', t => [t, { ...t, id: 13 }]],
]) test('购买前旧编号消失且' + label + '，证明未派发且不触碰其他页', async () => {
  const env = replacedTab({ candidates });
  const result = await mod.createTabScanner(env.browser).purchaseTab(env.page, { token: '购买', batchId: '本机' });
  assert.equal(result.status, 'needs_attention'); assert.equal(result.purchaseNotSent, true);
  assert.doesNotMatch(result.reason, /No tab with id/);
  assert.deepEqual(env.calls, [['query', 7]]);
});

test('购买前换号但页面已经解锁，只提取该页不再提交购买', async () => {
  const env = replacedTab();
  const result = await mod.createTabScanner(env.browser).purchaseTab(env.page, { token: '购买', batchId: '本机' });
  assert.equal(result.status, 'done', result.reason); assert.equal(result.tabId, 12);
  assert.equal(env.calls.filter(([kind]) => kind === 'batch.purchase').length, 0);
});

test('购买消息已发出后即使旧编号消失也不找替身、不重发', async () => {
  const env = replacedTab({ stage: 'batch.purchase' }), send = env.browser.tabs.sendMessage;
  let sentAt; // 准备阶段可查询原活动页；派发之后不得再找替身。
  env.browser.tabs.sendMessage = async (id, message) => {
    if (message.type === 'batch.purchase') sentAt = env.calls.length;
    const reply = await send(id, message);
    if (message.type === 'batch.extract') reply.extraction.purchaseRequired = true;
    return reply;
  };
  const result = await mod.createTabScanner(env.browser).purchaseTab(env.page, { token: '购买', batchId: '本机' });
  assert.equal(result.status, 'needs_attention'); assert.notEqual(result.purchaseNotSent, true);
  assert.match(result.reason, /核对/);
  assert.deepEqual(env.calls.filter(([kind]) => kind === 'batch.purchase'), [['batch.purchase', 1]]);
  assert.equal(env.calls.slice(sentAt).some(([kind]) => kind === 'query'), false);
});

test('购买消息通道阻塞时在截止时间内结束且不重发', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  env.browser.tabs.sendMessage = async (id, message) => {
    if (message.type === 'batch.purchase') {
      env.calls.push([message.type, id]);
      await new Promise((_, reject) => setTimeout(() => reject(new Error('购买通道未回执')), 100));
    }
    return send(id, message);
  };
  const started = Date.now();
  const result = await mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { token: '阻塞购买', batchId: '本机', timeoutMs: 25, readPurchase: async () => ({ state: 'preparing' }) },
  );
  assert.ok(Date.now() - started < 80);
  assert.equal(result.status, 'needs_attention');
  assert.notEqual(result.purchaseNotSent, true);
  assert.equal(env.calls.filter(([kind]) => kind === 'batch.purchase').length, 1);
});

test('已提交购买短暂进入严格付款地址时只读等待回到原帖', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  env.browser.tabs.sendMessage = async (id, message) => {
    if (message.type === 'batch.purchase') {
      env.calls.push([message.type, id]);
      env.tab.url = 'https://example.test/plugin.php?id=jnpar_pansell:pay';
      return { ok: true };
    }
    return send(id, message);
  };
  let checks = 0;
  const result = await mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: 'https://example.test/a' },
    { token: '付款导航', batchId: '本机', timeoutMs: 1000, readPurchase: async () => {
      checks++;
      if (checks === 1) return { state: 'submitted', submittedAt: 'now' };
      env.tab.url = 'https://example.test/a';
      return { state: 'done' };
    } },
  );
  assert.equal(result.status, 'done', result.reason);
  assert.equal(env.calls.filter(([kind]) => kind === 'batch.purchase').length, 1);
});

test('购买已提交时出现非付款 pendingUrl 立即停止且不重发', async () => {
  const env = environment({ purchaseRequired: true });
  const send = env.browser.tabs.sendMessage;
  env.browser.tabs.sendMessage = async (id, message) => {
    if (message.type === 'batch.purchase') env.calls.push([message.type, id]);
    const reply = await send(id, message);
    if (message.type === 'batch.purchase') env.tab.pendingUrl = 'https://example.test/other';
    return reply;
  };
  const result = await mod.createTabScanner(env.browser).purchaseTab(
    { tabId: 1, windowId: 7, url: env.tab.url },
    { token: '非法导航', batchId: '本机', timeoutMs: 1000, readPurchase: async () => ({ state: 'submitted', submittedAt: 'now' }) },
  );
  assert.equal(result.status, 'needs_attention');
  assert.match(result.reason, /移动|地址/);
  assert.equal(env.calls.filter(([kind]) => kind === 'batch.purchase').length, 1);
});
