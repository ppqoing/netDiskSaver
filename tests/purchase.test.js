import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../lib/purchase.js', import.meta.url), 'utf8'); // 加载实际购买流程。
const contentSource = await readFile(new URL('../content/content.js', import.meta.url), 'utf8'); // 使用真实消息入口验证期限传递。

// 离线加载真实购买模块和消息入口，仅替代浏览器通信，不启动页面或账户。
async function pingFixture() {
  const fixture = purchaseFixture(); // 可观察入口和最终按钮的点击次数。
  let listener; // 保存内容脚本注册的真实消息处理器。
  Object.assign(fixture.context, {
    window: { addEventListener() {} }, crypto: { randomUUID: () => 'document-1' },
    chrome: {
      runtime: { id: 'extension-1', onMessage: { addListener(value) { listener = value; } } },
      storage: { onChanged: { addListener() {} }, local: { get: () => new Promise(() => {}) } },
    },
  });
  fixture.context.window.top = fixture.context.window;
  fixture.page.protocol = 'https:';
  runInNewContext(source, fixture.context);
  await runInNewContext(contentSource, fixture.context);
  fixture.context.sessionStorage.setItem = () => assert.fail('预检不得写入存储');
  fixture.context.sessionStorage.removeItem = () => assert.fail('预检不得清理存储');
  fixture.ping = (preflightToken) => {
    let response; // 同步只读握手的回包。
    listener({ type: 'batch.ping', preflightToken }, { id: 'extension-1' }, value => { response = value; });
    return response;
  };
  return fixture;
}

test('预检握手：正文可交互且唯一同帖入口时回显本轮令牌，不点击或写入', async () => {
  for (const state of ['interactive', 'complete']) {
    const fixture = await pingFixture();
    fixture.context.document.readyState = state;
    const reply = fixture.ping('round-1');
    assert.equal(reply.preflightToken, 'round-1');
    assert.equal(reply.readyState, state);
    assert.equal(reply.instanceId, 'document-1');
    assert.equal(fixture.entryOpens, 0);
    assert.equal(fixture.confirmClicks, 0);
  }
});

test('预检握手：DOM 未就绪、入口不唯一或身份不符时不提供提前放行凭据', async () => {
  const changes = [
    f => { f.context.document.readyState = 'loading'; },
    f => { f.context.document.body = null; },
    f => { f.entry.target = '_blank'; },
    f => { f.entry.href = 'https://other.test/jnpar_pansell-pay.html?tid=101'; },
    f => { f.entry.href = 'https://example.test/jnpar_pansell-pay.html?tid=102'; },
    f => { f.entry.href = 'https://example.test/other.html?tid=101'; },
    f => { f.entry.getClientRects = () => []; },
    f => { f.context.getComputedStyle = () => ({ visibility: 'hidden' }); },
    f => { f.context.document.querySelectorAll = () => []; },
    f => { f.context.document.querySelectorAll = () => [f.entry, f.entry]; },
    f => { f.page.href = 'https://example.test/index.html'; },
  ]; // 每项只改变一个应阻止提前放行的条件。
  for (const change of changes) {
    const fixture = await pingFixture();
    change(fixture);
    const reply = fixture.ping('round-1');
    assert.equal(reply.preflightToken, undefined);
    assert.equal(reply.readyState, undefined);
    assert.equal(fixture.entryOpens, 0);
    assert.equal(fixture.confirmClicks, 0);
  }
});

test('普通或非法预检令牌握手不读取购买控件', async () => {
  const fixture = await pingFixture();
  fixture.context.document.querySelectorAll = () => assert.fail('普通握手不得执行预检');
  for (const token of [undefined, '', 1, {}, 'a'.repeat(101)]) {
    const reply = fixture.ping(token);
    assert.equal(reply.ok, true);
    assert.equal(reply.preflightToken, undefined);
    assert.equal(reply.readyState, undefined);
  }
});

// 入口缺少期限或指令已过期时，必须在调用购买模块之前拒绝。
test('批量消息：缺失或迟到的期限不打开购买入口', async () => {
  for (const deadlineAt of [undefined, 0, '1000']) {
    const fixture = purchaseFixture();
    let listener, response; // 捕获扩展消息监听器及其响应，不连接真实浏览器。
    Object.assign(fixture.context, {
      window: { addEventListener() {} }, crypto: { randomUUID: () => 'document-1' },
      chrome: {
        runtime: { id: 'extension-1', onMessage: { addListener(value) { listener = value; } } },
        storage: { onChanged: { addListener() {} }, local: { get: () => new Promise(() => {}) } },
      },
    });
    fixture.context.window.top = fixture.context.window;
    fixture.page.protocol = 'https:';
    runInNewContext(source, fixture.context);
    await runInNewContext(contentSource, fixture.context);
    listener({ type: 'batch.purchase', instanceId: 'document-1', url: fixture.page.href,
      batchId: 'batch-1', pageId: 'page-1', token: 'token-1', deadlineAt },
    { id: 'extension-1' }, value => { response = value; });
    assert.equal(response.ok, false);
    assert.equal(fixture.entryOpens, 0);
    assert.equal(fixture.confirmClicks, 0);
  }
});

// 批量授权截止后，迟到指令不能打开入口，更不能产生扣费。
test('批量购买：到达截止时间的操作不打开入口', async () => {
  const fixture = purchaseFixture();
  fixture.context.Date = class extends Date { static now() { return 0; } }; // 固定截止时刻。
  runInNewContext(source, fixture.context);
  await assert.rejects(fixture.context.NSPurchase.start({ deadlineAt: 0, draft: {}, status() {}, fill() {} }), /过期|超时/);
  assert.equal(fixture.entryOpens, 0);
  assert.equal(fixture.confirmClicks, 0);
});

// 后台已写入检查点也不代表仍有点击授权，返回时须重新验证绝对期限。
test('批量购买：检查点迟返回时不点击最终购买', async () => {
  const fixture = purchaseFixture({ delayed: true });
  runInNewContext(source, fixture.context);
  const pending = fixture.context.NSPurchase.start({ deadlineAt: 2000, draft: {}, status() {}, fill() {},
    beforeConfirm: async () => { fixture.advance(1000); } });
  const rejected = assert.rejects(pending, /过期|超时/);
  fixture.advance(1000);
  await rejected;
  assert.equal(fixture.confirmClicks, 0);
  assert.equal(fixture.context.sessionStorage.getItem('netdisk-saver:purchase-fill'), null);
});

// 表单在截止时刻才出现时，不能因为 DOM 已就绪而绕过期限。
test('批量购买：迟到确认表单不提交', async () => {
  const fixture = purchaseFixture({ delayed: true });
  runInNewContext(source, fixture.context);
  const pending = fixture.context.NSPurchase.start({ deadlineAt: 1000, draft: {}, status() {}, fill() {} });
  const rejected = assert.rejects(pending, /过期|超时/);
  fixture.advance(1000);
  await rejected;
  assert.equal(fixture.confirmClicks, 0);
});

// 页面禁用存储时，启动恢复检查应安静退出，不影响面板原有功能。
test('购买续跑：存储不可用时不抛出异常或触发填充', async () => {
  const context = { URL, location: { origin: 'https://example.test' } }; // 隔离页面环境，不发起真实购买。
  Object.defineProperty(context, 'sessionStorage', {
    get() { throw new Error('页面禁止访问 sessionStorage'); },
  });
  runInNewContext(source, context);
  const unexpected = () => assert.fail('没有恢复记录时不得改变页面');
  await assert.doesNotReject(context.NSPurchase.resume({ restore: unexpected, status: unexpected, fill: unexpected }));
});

// 损坏记录可能存在于受限页面，清理失败同样不能阻断普通链接提取。
test('购买续跑：损坏记录无法清理时仍安全退出', async () => {
  const context = {
    URL,
    location: { origin: 'https://example.test' },
    sessionStorage: {
      getItem() { return '{invalid'; },
      removeItem() { throw new Error('页面禁止删除记录'); },
    },
  };
  runInNewContext(source, context);
  const unexpected = () => assert.fail('损坏恢复记录不得触发操作');
  await assert.doesNotReject(context.NSPurchase.resume({ restore: unexpected, status: unexpected, fill: unexpected }));
});

// 构造只覆盖购买流程所需 DOM API 的离线页面，默认行为会模拟锚点离开原帖。
function purchaseFixture({ target = '', forms = 1, buttons = 1, disabled = false, errorText = '', noticeText = '', delayed = false } = {}) {
  const originalUrl = 'https://example.test/thread-101-1-1.html';
  const page = { href: originalUrl, origin: 'https://example.test', reloads: 0 };
  const storage = new Map();
  let dialog = null;
  let entryOpens = 0;
  let confirmClicks = 0;
  let now = 0;
  let observer = null;
  const fakeTimers = new Map();
  let nextTimer = 0;

  // 生成可见控件并保留事件监听，以验证入口默认动作是否被拦截。
  function node({ textContent = '', href = '', target: nodeTarget = '', disabled = false } = {}) {
    const listeners = new Map();
    return {
      textContent, href, target: nodeTarget, disabled,
      getClientRects: () => [{}],
      addEventListener(type, listener, options) {
        const list = listeners.get(type) || [];
        list.push({ listener, capture: options === true || options?.capture === true });
        listeners.set(type, list);
      },
      removeEventListener(type, listener) {
        listeners.set(type, (listeners.get(type) || []).filter(item => item.listener !== listener));
      },
      click() {
        if (this.isSubmit) {
          confirmClicks++;
          this.onClick?.({ target: this, preventDefault() {} });
          return;
        }
        this.dispatchClick();
      },
      dispatchClick() {
        const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
        for (const item of (listeners.get('click') || []).filter(item => item.capture)) item.listener(event);
        this.onClick?.(event);
        for (const item of (listeners.get('click') || []).filter(item => !item.capture)) item.listener(event);
        if (!event.defaultPrevented) page.href = this.href;
      },
    };
  }

  // 生成符合 Discuz 约定的确认表单，按参数制造重复表单供安全边界测试。
  function makeForm() {
    const tid = node({ textContent: '', disabled: false });
    tid.value = '101';
    const button = node({ textContent: '购买', disabled });
    button.isSubmit = true;
    const form = {
      method: 'post', action: 'https://example.test/plugin.php?id=jnpar_pansell:pay',
      getClientRects: () => [{}], buttons: [button], tid,
      querySelector(selector) {
        if (selector === '[name="tid"]') return this.tid;
        if (selector === 'button[type="submit"][name="submit"]') return this.buttons[0] || null;
        if (selector === '.alert_error' || selector === '.alert_info, .alert_right') return null;
        return null;
      },
      querySelectorAll(selector) {
        return selector === 'button[type="submit"][name="submit"]' ? this.buttons : [];
      },
    };
    button.form = form;
    button.onClick = () => { dialog.textContent = '购买成功'; };
    for (let index = 1; index < buttons; index++) {
      const duplicate = node({ textContent: '购买', disabled });
      duplicate.isSubmit = true; duplicate.form = form;
      form.buttons.push(duplicate);
    }
    return form;
  }

  // 生成弹窗查询结果；表单列表可包含多个可见副本。
  function makeDialog() {
    const formList = Array.from({ length: forms }, makeForm);
    return {
      textContent: errorText || noticeText || '购买', forms: formList,
      getClientRects: () => [{}],
      querySelector(selector) {
        if (selector === 'form#jnpar_pay_win1form') return this.forms[0] || null;
        if (selector === '.alert_error') return errorText ? { textContent: errorText } : null;
        if (selector === '.alert_info, .alert_right') return this.textContent === '购买成功' ? { textContent: this.textContent } : null;
        return null;
      },
      querySelectorAll(selector) {
        return selector === 'form#jnpar_pay_win1form' ? this.forms : [];
      },
    };
  }

  const entry = node({
    textContent: '点击购买', target,
    href: 'https://example.test/jnpar_pansell-pay.html?tid=101',
  });
  // 打开弹窗；延迟 fixture 由测试手动推进时间，模拟超过旧 15 秒限制的页面。
  function openDialog() {
    dialog = makeDialog();
    if (disabled) setTimeout(() => { dialog.forms[0].buttons[0].disabled = false; }, 150);
  }
  entry.onClick = () => { entryOpens++; if (!delayed) openDialog(); };

  // 触发 DOM 观察器，模拟动态表单到达而不实际等待 16 秒。
  function advance(milliseconds) {
    now += milliseconds;
    if (delayed && !dialog) openDialog();
    observer?.callback();
  }

  const context = {
    URL, location: page, sessionStorage: {
      getItem(key) { return storage.get(key) || null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); },
    },
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      querySelectorAll(selector) {
        if (selector === 'a.jnpar-buybtn') return [entry];
        if (selector === '#fwin_content_jnpar_pay_win1') return dialog ? [dialog] : [];
        return [];
      },
      querySelector(selector) {
        if (selector === 'a.jnpar-buybtn') return entry;
        if (selector === '#fwin_content_jnpar_pay_win1') return dialog;
        return null;
      },
      readyState: 'complete', body: {},
    },
    setInterval: delayed ? (callback) => { const id = ++nextTimer; fakeTimers.set(id, callback); return id; } : setInterval,
    clearInterval: delayed ? (id) => { fakeTimers.delete(id); } : clearInterval,
  };
  if (delayed) {
    context.Date = class TestDate extends Date { static now() { return now; } };
    context.document.documentElement = {};
    context.MutationObserver = class TestMutationObserver {
      constructor(callback) { this.callback = callback; }
      observe() { observer = this; }
      disconnect() { if (observer === this) observer = null; }
    };
  }
  page.reload = () => { page.reloads++; };
  return { context, page, entry, advance, get dialog() { return dialog; }, get entryOpens() { return entryOpens; }, get confirmClicks() { return confirmClicks; } };
}

// 正式流程必须暂时拦截入口默认导航，同时让站点已有处理器创建原帖弹窗。
test('正式购买：只打开同帖入口一次并留在原帖等待结果', async () => {
  const fixture = purchaseFixture();
  runInNewContext(source, fixture.context);
  await assert.doesNotReject(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill: () => assert.fail('不得绕过购买'), }));
  assert.equal(fixture.entryOpens, 1);
  assert.equal(fixture.page.href, 'https://example.test/thread-101-1-1.html');
  assert.equal(fixture.confirmClicks, 1);
  assert.equal(fixture.page.reloads, 1);
});

// 成功样本里的站点会在后台脚本加载结束后补发 DOMContentLoaded；按钮可能早已可见。
test('入口受站点延迟启用时，浏览器原生就绪不会提前点击，站点就绪后只确认一次', async () => {
  const fixture = purchaseFixture(), document = fixture.context.document;
  const listeners = new Set(); // 同时观察文档开始时的监听和本次等待。
  document.addEventListener = (type, fn) => { if (type === 'DOMContentLoaded') listeners.add(fn); };
  document.removeEventListener = (_type, fn) => listeners.delete(fn);
  fixture.entry.getAttribute = name => name === 'onclick' ? 'if (!window.__cfRLUnblockHandlers) return false; showWindow();return false;' : null;
  runInNewContext(source, fixture.context);
  const emit = isTrusted => { for (const listener of [...listeners]) listener({ target: document, isTrusted }); };
  emit(true); // 真实页面此时甚至可能已经 complete；不是站点开放入口的凭据。
  const pending = fixture.context.NSPurchase.start({ status() {}, fill: () => assert.fail('仍为锁定帖') });
  const early = fixture.entryOpens;
  emit(false); await pending;
  assert.equal(early, 0); assert.equal(fixture.entryOpens, 1); assert.equal(fixture.confirmClicks, 1);
});

test('确有弹窗但没有表单时，超时指出最后阶段且不授权购买', async () => {
  const fixture = purchaseFixture({ delayed: true, forms: 0 });
  runInNewContext(source, fixture.context);
  const pending = fixture.context.NSPurchase.start({ status() {}, fill() {}, beforeConfirm: () => assert.fail('没有表单不得确认') });
  fixture.advance(45001);
  await assert.rejects(pending, /弹窗.*表单.*未点击最终购买/);
  assert.equal(fixture.confirmClicks, 0);
});

test('批量预检后入口消失但楼主下载区未解锁，不能回报已完成', async () => {
  const fixture = purchaseFixture();
  fixture.context.document.querySelectorAll = () => [];
  fixture.context.NSPageExtractor = { purchaseBoxState: () => 'locked' };
  runInNewContext(source, fixture.context);
  let completed = false;
  await assert.rejects(fixture.context.NSPurchase.start({batch:{},status(){},fill(){ completed = true; }}), /未确认解锁/);
  assert.equal(completed,false); assert.equal(fixture.confirmClicks,0);
});

// 多个可见完整表单不能猜测目标，否则可能向错误交易提交。
test('正式购买：重复确认表单直接停止且不点击最终按钮', async () => {
  const fixture = purchaseFixture({ forms: 2 });
  runInNewContext(source, fixture.context);
  await assert.rejects(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} }), /多个|唯一/);
  assert.equal(fixture.confirmClicks, 0);
});

// 同一表单存在多个可见确认按钮时也不能猜测哪个按钮代表扣费。
test('正式购买：重复确认按钮直接停止且不提交', async () => {
  const fixture = purchaseFixture({ buttons: 2 });
  runInNewContext(source, fixture.context);
  await assert.rejects(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} }), /多个|唯一/);
  assert.equal(fixture.confirmClicks, 0);
});

// 最终按钮初始禁用时只等待状态变化，不以不可提交状态误判失败。
test('正式购买：等待确认按钮启用后才点击', async () => {
  const fixture = purchaseFixture({ disabled: true });
  runInNewContext(source, fixture.context);
  await assert.doesNotReject(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} }));
  assert.equal(fixture.confirmClicks, 1);
});

// 动态页面超过旧 15 秒窗口才补齐表单时，仍在有界等待内完成且只确认一次。
test('正式购买：超过旧等待时限的表单到达后仍只提交一次', async () => {
  const fixture = purchaseFixture({ delayed: true });
  runInNewContext(source, fixture.context);
  const pending = fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} });
  await new Promise(resolve => setImmediate(resolve));
  fixture.advance(16000);
  await assert.doesNotReject(pending);
  assert.equal(fixture.entryOpens, 1);
  assert.equal(fixture.confirmClicks, 1);
});

// 入口若声明打开其他窗口，正式流程不应擅自接管或触发站点处理器。
test('正式购买：跨窗口入口拒绝且不打开弹窗', async () => {
  const fixture = purchaseFixture({ target: '_blank' });
  runInNewContext(source, fixture.context);
  await assert.rejects(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} }), /窗口|入口/);
  assert.equal(fixture.entryOpens, 0);
  assert.equal(fixture.page.href, 'https://example.test/thread-101-1-1.html');
});

// 登录失效或服务端错误应在等待表单阶段立即停止，不触发最终购买。
test('正式购买：登录错误早停且不点击最终按钮', async () => {
  const fixture = purchaseFixture({ errorText: '请先登录' });
  runInNewContext(source, fixture.context);
  await assert.rejects(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} }), /登录/);
  assert.equal(fixture.confirmClicks, 0);
});

// 表单中的风险提示不是服务端失败，不能因为出现“积分不足”字样而误停。
test('正式购买：普通积分说明不误判为支付失败', async () => {
  const fixture = purchaseFixture({ noticeText: '若积分不足，请先充值后再购买' });
  runInNewContext(source, fixture.context);
  await assert.doesNotReject(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {} }));
  assert.equal(fixture.confirmClicks, 1);
});

// 检查点回调期间若 action 被改写，必须在最终点击前再次拒绝。
test('正式购买：检查点后 action 改变时不提交', async () => {
  const fixture = purchaseFixture();
  runInNewContext(source, fixture.context);
  const beforeConfirm = async () => { fixture.dialog.forms[0].action += '&source=changed'; };
  await assert.rejects(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {}, beforeConfirm }), /改变|符合|停止/);
  assert.equal(fixture.confirmClicks, 0);
});

// 按钮的 formaction 覆盖值也属于提交身份，检查点后变化必须停止。
test('正式购买：检查点后 formaction 覆盖改变时不提交', async () => {
  const fixture = purchaseFixture();
  runInNewContext(source, fixture.context);
  const beforeConfirm = async () => {
    fixture.dialog.forms[0].buttons[0].formAction = 'https://example.test/plugin.php?id=jnpar_pansell:pay&source=changed';
  };
  await assert.rejects(fixture.context.NSPurchase.start({ draft: {}, status() {}, fill() {}, beforeConfirm }), /改变|符合|停止/);
  assert.equal(fixture.confirmClicks, 0);
});
