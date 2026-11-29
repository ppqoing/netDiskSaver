import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchTabGuard } from '../workbench/tab-guard.js';

// 记录查询、页面消息与会话写入，以真实标签 ID 模拟“创建事件先于创建回执”的顺序。
function fixture({ local = {}, session = {}, initialTabs = [] } = {}) {
  const tabs = new Map(initialTabs.map(t => [t.id, t])), prompts = new Map(), popups = [];
  const counts = { queries: 0, writes: 0 }; let nextId = Math.max(9, ...tabs.keys()) + 1;
  const area = data => ({
    get: async key => ({ [key]: structuredClone(data[key]) }),
    set: async patch => { Object.assign(data, structuredClone(patch)); if (data === session) counts.writes++; },
    remove: async key => { delete data[key]; },
  });
  const event = () => { const listeners = []; return { addListener: fn => listeners.push(fn), emit: (...args) => listeners.forEach(fn => fn(...args)) }; };
  const api = { runtime: { id: 'abc', getURL: path => 'chrome-extension://abc/' + path, onStartup: event() }, storage: { local: area(local), session: area(session) },
    tabs: { onCreated: event(), onUpdated: event(), onReplaced: event(), onRemoved: event(),
      query: async () => { counts.queries++; return [...tabs.values()]; }, get: async id => tabs.get(id),
      create: async options => { const tab = { id: nextId++, windowId: 1, status: 'complete', title: options.url, ...options };
        tabs.set(tab.id, tab); api.tabs.onCreated.emit(tab); return tab; },
      sendMessage: async (id, msg) => { if (msg.type === 'show-prompt') prompts.set(msg.prompt.token, { host: id, ...msg.prompt }); else prompts.delete(msg.token); return { shown: true }; },
      remove: async id => { tabs.delete(id); api.tabs.onRemoved.emit(id); } },
    windows: { onRemoved: event(), getAll: async () => [...new Set([...tabs.values()].map(t => t.windowId))].map(id => ({ id, type: 'normal' })),
      create: async o => { popups.push(o); return { id: 88 }; }, remove: async () => {} } };
  const guard = createWorkbenchTabGuard(api);
  const settings = { id: 'abc', frameId: 2, url: api.runtime.getURL('options/settings.html'), tab: { id: 2, url: api.runtime.getURL('batch/manager.html') } };
  const toggle = enabled => guard.route({ type: 'tabGuard.setEnabled', enabled }, settings);
  const silence = enabled => guard.route({ type: 'tabGuard.setSilent', enabled }, settings);
  const prefs = () => guard.route({ type: 'tabGuard.getSettings' }, settings);
  return { api, guard, counts, tabs, prompts, popups, toggle, silence, prefs, local, session };
}

test('尊重以前手动关闭的提醒：不枚举或写入标签；只有设置页能重新开启，关闭不影响网页', async () => {
  const { api, guard, counts, tabs, toggle, local, session, prompts } = fixture({ local: { 'workbench.tabGuard.enabled': false } });
  const old = await api.tabs.create({ url: 'https://example.test/a' });
  const source = await api.tabs.create({ url: 'https://example.test/b' });
  await guard.idle();
  assert.deepEqual(counts, { queries: 0, writes: 0 });
  const forged = await guard.route({ type: 'tabGuard.setEnabled', enabled: true }, { id: 'abc', frameId: 0, url: old.url, tab: old });
  assert.equal(forged.ok, false);
  assert.equal((await toggle(true)).enabled, true);
  const fresh = await api.tabs.create({ url: old.url, openerTabId: source.id });
  await guard.idle();
  const [prompt] = prompts.values();
  assert.equal(prompt.oldTab.id, old.id); assert.equal(prompt.host, source.id);
  const result = await guard.route({ type: 'decide', choice: 'close', token: prompt.token }, { id: 'abc', frameId: 0, url: old.url, tab: old });
  assert.equal(result.ok, false); assert.ok(tabs.has(fresh.id));
  await toggle(false); await guard.idle();
  assert.equal(prompts.size, 0); assert.equal(tabs.size, 3);
  assert.ok(!JSON.stringify([local, session]).includes(old.url));
});

test('未配置时默认提醒且不静默；相同网址只提示，两个真实网页都保留', async () => {
  const env = fixture(), url = 'https://example.test/article';
  const old = await env.api.tabs.create({ url }), copy = await env.api.tabs.create({ url, openerTabId: old.id });
  await env.guard.idle();
  const state = await env.prefs();
  assert.equal(state.enabled, true); assert.equal(state.silent, false);
  assert.equal(env.prompts.size, 1); assert.ok(env.tabs.has(old.id) && env.tabs.has(copy.id));
});

test('静默只处理开启后新开的完整网址副本；原有提示、同标题不同网址、固定页及临时页均不被自动关闭', async () => {
  const env = fixture(), create = options => env.api.tabs.create(options), url = 'https://example.test/post?p=1#body';
  const other = await create({ url: 'https://example.test/another', title: '同名' });
  const old = await create({ url, title: '原文' });
  const titledNormal = await create({url:url+'?不同',title:old.title,openerTabId:old.id}); await env.guard.idle();
  assert.ok(env.tabs.has(titledNormal.id)); assert.equal([...env.prompts.values()].some(p=>p.tabId===titledNormal.id),false);
  const pending = await create({ url, title: '原文', openerTabId: old.id });
  await env.guard.idle();
  const promptsBefore = env.prompts.size + env.popups.length;
  assert.equal((await env.silence(true)).silent, true);
  const copy = await create({ url, title: other.title, openerTabId: old.id }); // 更早且同标题的页面不能遮盖真正同址的旧页。
  await env.guard.idle();
  assert.equal(env.tabs.has(copy.id), false); assert.ok(env.tabs.has(pending.id) && env.tabs.has(old.id));
  assert.equal(env.prompts.size + env.popups.length, promptsBefore);
  const titled = await create({ url: url + '2', title: old.title, openerTabId: old.id }); await env.guard.idle();
  assert.ok(env.tabs.has(titled.id)); assert.equal([...env.prompts.values()].some(p => p.tabId === titled.id),false);
  const pinned = await create({ url, pinned: true }); const temporary = await env.guard.createTemporaryTab({ url, active: false });
  await env.guard.idle(); assert.ok(env.tabs.has(pinned.id) && env.tabs.has(temporary.id));
});

test('静默模式不接受网页发来的开启指令，关闭总开关或浏览器启动都恢复为非静默', async () => {
  const env = fixture(), foreign = { id: 'abc', frameId: 0, url: 'https://example.test/a', tab: {id: 2} };
  assert.equal((await env.guard.route({ type: 'tabGuard.setSilent', enabled: true }, foreign)).ok, false);
  await env.silence(true); await env.toggle(false);
  assert.equal((await env.silence(true)).ok, false); await env.toggle(true); assert.equal((await env.prefs()).silent, false);
  await env.silence(true);
  const resumed = fixture({ local: env.local, session: env.session }); // 模拟后台休眠后恢复原会话。
  assert.equal((await resumed.prefs()).silent, true);
  resumed.api.runtime.onStartup.emit(); assert.equal((await resumed.prefs()).silent, false);
  assert.equal((await fixture({ local: env.local }).prefs()).silent, false);
});

test('保留别的浏览器窗口时不清静默，关掉最后窗口即使 Edge 进程仍在也要清', async () => {
  const env = fixture(); await env.api.tabs.create({url:'https://example.test/a'});
  await env.silence(true); env.api.windows.onRemoved.emit(22); await env.guard.idle();
  assert.equal((await env.prefs()).silent, true);
  env.tabs.clear(); env.api.windows.onRemoved.emit(1); await env.guard.idle();
  assert.equal((await env.prefs()).silent, false);
});

test('静默删除前复核两端：目标已跳转、参照页已关闭或跨隐私模式时保留新页', async () => {
  for (const change of ['导航', '关闭旧页', '隐私']) {
    const env = fixture(), url = 'https://example.test/1';
    const old = await env.api.tabs.create({url}); await env.silence(true);
    const fresh = await env.api.tabs.create({url, openerTabId: old.id});
    const get = env.api.tabs.get;
    env.api.tabs.get = async id => {
      const tab = await get(id);
      if (change === '关闭旧页' && id === old.id) return undefined;
      return id !== fresh.id ? tab : { ...tab, ...(change === '导航' ? { pendingUrl: url + '#new' } : change === '隐私' ? {incognito:true} : {}) };
    };
    await env.guard.idle(); assert.ok(env.tabs.has(fresh.id), change);
  }
});

test('临时补扫页按浏览器返回的编号排除，不误伤同时打开相同网址的用户页面', async () => {
  const { api, guard, prompts, popups, toggle } = fixture();
  const source = await api.tabs.create({ url: 'https://example.test/source' });
  await toggle(true);
  const options = { url: 'https://example.test/post', openerTabId: source.id, active: false };
  const [temporary, first] = await Promise.all([guard.createTemporaryTab(options), api.tabs.create(options)]);
  await guard.idle();
  assert.equal(prompts.size + popups.length, 0);
  const second = await api.tabs.create(options); await guard.idle();
  const [prompt] = prompts.values(); assert.equal(prompt.oldTab.id, first.id); assert.equal(prompt.tabId, second.id);
  assert.notEqual(prompt.oldTab.id, temporary.id);
});

test('创建事件暂缺来源，但浏览器随后补上 opener 时，提示显示在真实来源页而非当前活动页', async () => {
  const { api, guard, tabs, prompts, toggle } = fixture();
  const host = await api.tabs.create({ url: 'https://example.test/host' });
  const old = await api.tabs.create({ url: 'https://example.test/article' });
  await api.tabs.create({ url: 'chrome-extension://abc/batch/manager.html', active: true });
  await toggle(true);
  const fresh = await api.tabs.create({ url: old.url, active: false });
  tabs.set(fresh.id, { ...fresh, openerTabId: host.id });
  await guard.idle();
  assert.equal([...prompts.values()][0]?.host, host.id);
});

test('577 个已存在标签同时刷新，不按每个更新枚举或写回整个工作区', async () => {
  const { api, guard, counts, tabs, toggle } = fixture();
  for (let id = 1; id <= 577; id++) await api.tabs.create({ url: 'https://example.test/' + id });
  await toggle(true);
  const start = { ...counts };
  for (const t of tabs.values()) api.tabs.onUpdated.emit(t.id, { status: 'complete' }, t);
  await guard.idle();
  assert.ok(counts.queries - start.queries <= 1); assert.ok(counts.writes - start.writes <= 1);
});

test('一次批量关闭产生的大量移除事件合并写回，不逐个重写整个工作区', async () => {
  const { api, guard, counts, tabs, toggle } = fixture();
  for (let id = 0; id < 120; id++) await api.tabs.create({ url: 'https://example.test/' + id });
  await toggle(true); const start = counts.writes;
  for (const id of [...tabs.keys()].slice(1)) await api.tabs.remove(id);
  await guard.idle(); assert.equal(tabs.size, 1); assert.ok(counts.writes - start <= 2);
});

test('撤回独立确认窗时只关原确认标签，即使用户把其他网页移入了这个窗口', async () => {
  const { api, guard, tabs, toggle } = fixture();
  const old = await api.tabs.create({ url: 'https://example.test/a' });
  api.windows.create = async ({ url }) => {
    const confirm = { id: 101, windowId: 80, url, status: 'complete' }; tabs.set(101, confirm); return { id: 80, tabs: [confirm] };
  };
  api.windows.remove = async id => { for (const tab of tabs.values()) if (tab.windowId === id) tabs.delete(tab.id); };
  await toggle(true); await api.tabs.create({ url: old.url }); await guard.idle();
  tabs.set(102, { id: 102, windowId: 80, url: 'https://example.test/unrelated' });
  await toggle(false);
  assert.ok(tabs.has(102)); assert.equal(tabs.has(101), false);
});

test('隐私窗口不会向普通窗口展示其重复内容，缺少来源页时只在新的隐私页内确认', async () => {
  const { api, guard, popups, prompts, toggle } = fixture();
  const normal = await api.tabs.create({ url: 'https://example.test/same' });
  const original = await api.tabs.create({ url: normal.url, incognito: true, windowId: 3 });
  await toggle(true);
  const fresh = await api.tabs.create({ url: original.url, incognito: true, windowId: 3, openerTabId: normal.id });
  await guard.idle(); const [prompt] = prompts.values();
  assert.equal(popups.length, 0); assert.equal(prompt.host, fresh.id); assert.equal(prompt.oldTab.id, original.id);
});
