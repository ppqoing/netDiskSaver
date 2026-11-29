import test from 'node:test';
import assert from 'node:assert/strict';
import { TabGuard } from '../guard.js';

// 浏览器 API 测试适配器：在内存中保留真实的标签页、窗口与会话存储副作用。
function fixture(initialTabs = [{ id: 1, url: 'https://example.com/a', title: '文章' }]) {
  // 测试数据独立于实现的状态格式，不从被测函数生成期望值。
  const tabs = new Map(initialTabs.map((tab) => [tab.id,
    { windowId: 10, status: 'complete', incognito: false, ...tab }]));
  const windows = new Map();
  const pagePrompts = new Map(); // 模拟原页面真正收到的提示及撤销消息。
  const session = {};
  let nextWindowId = 20;
  const api = {
    runtime: { getURL: (path) => `chrome-extension://test/${path}` },
    storage: { session: {
      get: async () => structuredClone(session),
      set: async (data) => Object.assign(session, structuredClone(data)),
    } },
    tabs: {
      query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
      get: async (id) => {
        if (!tabs.has(id)) throw new Error('标签页不存在');
        return { ...tabs.get(id) };
      },
      remove: async (id) => { tabs.delete(id); },
      update: async (id, changes) => Object.assign(tabs.get(id), changes),
      sendMessage: async (id, message) => {
        if (!tabs.has(id)) throw new Error('原页面不存在');
        if (message.type === 'show-prompt') pagePrompts.set(message.prompt.token, { tabId: id, ...message.prompt });
        if (message.type === 'dismiss-prompt') pagePrompts.delete(message.token);
        return { shown: true };
      },
    },
    scripting: { executeScript: async () => [] },
    windows: {
      create: async (options) => {
        // 确认窗口也会包含一个扩展标签页，便于测试后台恢复。
        const id = nextWindowId++;
        windows.set(id, { id, ...options });
        tabs.set(1000 + id, { id: 1000 + id, windowId: id, url: options.url, status: 'complete' });
        return { id };
      },
      remove: async (id) => { windows.delete(id); tabs.delete(1000 + id); },
      update: async (id, changes) => Object.assign(windows.get(id) || {}, changes),
    },
  };
  // 通过公开生命周期方法发送事件，返回模拟的用户可见窗口。
  const guard = new TabGuard(api);
  async function add(id = 2, changes = {}) {
    const tab = { id, windowId: 10, status: 'complete', incognito: false,
      url: 'https://example.com/a', title: '文章', ...changes };
    tabs.set(id, tab);
    await guard.created(tab);
    return tab;
  }
  async function update(id, changes) {
    Object.assign(tabs.get(id), changes);
    await guard.updated(id, changes);
  }
  function promptToken() {
    return new URL([...windows.values()][0].url).hash.slice(1);
  }
  return { api, guard, tabs, windows, pagePrompts, add, update, promptToken };
}

test('检测到重复后只弹一次；保留不会删除任何页面或再次提示', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  assert.equal(context.windows.size, 1);
  const token = context.promptToken();
  assert.equal((await context.guard.getPrompt(token)).reason, 'both');
  await context.update(2, { title: '文章' });
  assert.equal(context.windows.size, 1);
  await context.guard.decide(token, 'keep');
  assert.ok(context.tabs.has(1) && context.tabs.has(2));
  assert.equal(context.windows.size, 0);
  await context.update(2, { title: '文章' });
  assert.equal(context.windows.size, 0);
});

test('确认关闭只删除新标签页并结束提示', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  assert.equal(context.windows.size, 1);
  assert.equal((await context.guard.decide(context.promptToken(), 'close')).ok, true);
  assert.ok(context.tabs.has(1));
  assert.equal(context.tabs.has(2), false);
  assert.equal(context.windows.size, 0);
});

test('旧页已关闭时不删除新页', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  assert.equal(context.windows.size, 1);
  context.tabs.delete(1);
  const result = await context.guard.decide(context.promptToken(), 'close');
  assert.equal(result.ok, false);
  assert.ok(context.tabs.has(2));
});

test('新页已经跳转但事件尚未处理时，关闭前仍会保留', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  assert.equal(context.windows.size, 1);
  Object.assign(context.tabs.get(2), { url: 'https://example.com/other', title: '其它文章' });
  assert.equal((await context.guard.decide(context.promptToken(), 'close')).ok, false);
  assert.ok(context.tabs.has(2));
});

test('等待首次加载完成，并支持加载后异步更新标题', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add(2, { url: 'about:blank', title: '', status: 'loading' });
  await context.update(2, { url: 'https://example.com/b', title: '文章', status: 'loading' });
  assert.equal(context.windows.size, 0);
  await context.update(2, { status: 'complete', title: '不同标题' });
  assert.equal(context.windows.size, 0);
  await context.update(2, { title: '文章' });
  assert.equal(context.windows.size, 1);
  assert.equal((await context.guard.getPrompt(context.promptToken())).reason, 'title');
});

test('已有页面加载晚于新页时仍能根据最终标题提醒', async () => {
  const context = fixture([{ id: 1, url: 'https://example.com/a', title: '', status: 'loading' }]);
  await context.guard.start();
  await context.add(2, { url: 'https://example.com/b' });
  assert.equal(context.windows.size, 0);
  await context.update(1, { status: 'complete', title: '文章' });
  assert.equal(context.windows.size, 1);
});

test('安装前已有页与新页首次加载后的再次导航不触发检查', async () => {
  const context = fixture([{ id: 1, url: 'https://example.com/a', title: '文章' },
    { id: 9, url: 'https://example.com/b', title: '其它' }]);
  await context.guard.start();
  await context.update(9, { title: '文章' });
  await context.add(2, { url: 'https://example.com/c', title: '独立页面' });
  await context.update(2, { status: 'loading', url: 'https://example.com/a' });
  await context.update(2, { status: 'complete', title: '文章' });
  assert.equal(context.windows.size, 0);
});

test('关闭确认窗口等同保留，并在后台重启后记住这个决定', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  assert.equal(context.windows.size, 1);
  const windowId = [...context.windows.keys()][0];
  await context.api.windows.remove(windowId);
  await context.guard.windowRemoved(windowId);
  const restarted = new TabGuard(context.api);
  await restarted.start();
  await restarted.updated(2, { title: '文章' });
  assert.ok(context.tabs.has(2));
  assert.equal(context.windows.size, 0);
});

test('后台重启后已打开的确认窗口仍能关闭正确的新页', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  assert.equal(context.windows.size, 1);
  const token = context.promptToken();
  const restarted = new TabGuard(context.api);
  await restarted.start();
  assert.equal((await restarted.getPrompt(token)).reason, 'both');
  await restarted.decide(token, 'close');
  assert.ok(context.tabs.has(1));
  assert.equal(context.tabs.has(2), false);
});

test('并发创建时仅后一个页提示，用户手动关新页也会撤销确认窗口', async () => {
  const context = fixture([]);
  await context.guard.start();
  await Promise.all([context.add(20), context.add(2)]);
  assert.equal(context.windows.size, 1);
  assert.equal((await context.guard.getPrompt(context.promptToken())).tabId, 2);
  context.tabs.delete(2);
  await context.guard.removed(2);
  assert.equal(context.windows.size, 0);
  assert.ok(context.tabs.has(20));
});

test('从原页面打开后台新标签时在原页面提示，且只能关闭新标签', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add(2, { openerTabId: 1, active: false });
  assert.equal(context.pagePrompts.size, 1);
  assert.equal(context.windows.size, 0);
  const [token, prompt] = [...context.pagePrompts][0];
  assert.equal(prompt.hostTabId, 1);
  assert.equal((await context.guard.decide(token, 'close', 9)).ok, false, '其它页面不能决定本提示');
  assert.equal(context.tabs.has(2), true);
  assert.equal((await context.guard.decide(token, 'close', 1)).ok, true);
  assert.equal(context.tabs.has(1), true);
  assert.equal(context.tabs.has(2), false);
  assert.equal(context.pagePrompts.size, 0);
});

test('右键打开尚未完成加载的新页，同网址也能在原页面及时提示', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add(2, { openerTabId: 1, active: false, url: '', title: '', status: 'loading',
    pendingUrl: 'https://example.com/a' });
  assert.equal(context.pagePrompts.size, 1);
  const token = [...context.pagePrompts.keys()][0];
  assert.equal((await context.guard.decide(token, 'close', 1)).ok, true);
  assert.equal(context.tabs.has(2), false);
});

test('Edge 缺少 openerTabId 时，后台新页使用同窗口原活动页', async () => {
  const context = fixture([{ id: 1, url: 'https://example.com/a', title: '文章', active: true }]);
  await context.guard.start();
  await context.add(2, { active: false });
  assert.equal(context.pagePrompts.size, 1);
  assert.equal([...context.pagePrompts.values()][0].hostTabId, 1);
});

test('工作区标签延迟出现在浏览器查询中，也参与已有页比较', async () => {
  const context = fixture([]);
  await context.guard.start();
  // 恢复的工作区标签没有完整的新建事件，但已能通过 tabs.query 查询到。
  context.tabs.set(10, { id: 10, windowId: 20, url: 'https://example.com/saved', title: '文章',
    status: 'unloaded', discarded: true, incognito: false });
  await context.add(2, { url: 'https://example.com/new' });
  assert.equal(context.windows.size, 1);
  assert.equal((await context.guard.getPrompt(context.promptToken())).reason, 'title');
});

test('原页面导航会撤销页内提示并保留后台新页', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add(2, { openerTabId: 1, active: false });
  assert.equal(context.pagePrompts.size, 1);
  await context.update(1, { status: 'loading', url: 'https://example.com/elsewhere' });
  assert.equal(context.pagePrompts.size, 0);
  assert.equal(context.tabs.has(2), true);
});

test('原页不能注入提示时回退到独立确认窗口', async () => {
  const context = fixture();
  context.api.scripting.executeScript = async () => { throw new Error('此页面禁止注入'); };
  await context.guard.start();
  await context.add(2, { openerTabId: 1, active: false });
  assert.equal(context.windows.size, 1);
  assert.equal(context.pagePrompts.size, 0);
});

test('等待用户确认时已有页进入休眠并更换编号，仍能关闭正确的新页', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add();
  const token = context.promptToken();
  context.tabs.set(10, { ...context.tabs.get(1), id: 10, status: 'unloaded', discarded: true });
  context.tabs.delete(1);
  await context.guard.replaced(10, 1);
  assert.equal((await context.guard.decide(token, 'close')).ok, true);
  assert.equal(context.tabs.has(2), false);
  assert.equal(context.tabs.has(10), true);
});

test('原页面内的提示在后台恢复后仍可处理', async () => {
  const context = fixture();
  await context.guard.start();
  await context.add(2, { openerTabId: 1, active: false });
  const token = [...context.pagePrompts.keys()][0];
  const restarted = new TabGuard(context.api);
  await restarted.start();
  assert.equal((await restarted.decide(token, 'keep', 1)).ok, true);
  assert.equal(context.tabs.has(2), true);
  assert.equal(context.pagePrompts.size, 0);
});

// 独立弹窗也应保留原页面；禁止确认后自动激活其它窗口的匹配页。
for (const choice of ['keep', 'close']) {
  test(`独立确认选择 ${choice} 后原页面仍保持活动`, async () => {
    const context = fixture([
      { id: 1, windowId: 30, url: 'https://example.com/a', title: '文章', active: false },
      { id: 3, windowId: 10, url: 'https://example.com/source', title: '原页面', active: true },
    ]);
    context.api.scripting.executeScript = async () => { throw new Error('此页面禁止注入'); };
    await context.guard.start();
    await context.add(2, { openerTabId: 3, active: false });
    assert.equal(context.windows.size, 1);
    assert.equal((await context.guard.decide(context.promptToken(), choice)).ok, true);
    assert.equal(context.tabs.get(3).active, true);
    assert.equal(context.tabs.get(1).active, false, '不应激活已有重复页面');
    assert.equal(context.tabs.has(2), choice === 'keep');
  });
}
