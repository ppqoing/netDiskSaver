// 保留原批次页地址：历史书签、数据库身份以及文件写入宿主均可原地升级。
export const WORKBENCH_PAGE = 'batch/manager.html';
const views = new Set(['batch', 'dedup', 'tabs', 'names', 'settings']); // 只接受已登记分区，外部输入不能提供导航 URL。

// 比较协议、扩展 ID 和完整路径，不能把前缀相似的网页或其他扩展视为管理页。
function ownPage(browser, address, path) {
  try { const url = new URL(address); return url.protocol === 'chrome-extension:' && url.hostname === browser.runtime.id && url.pathname === '/' + path; }
  catch { return false; }
}

// 后台仅信任工作台顶层及它的特定同源管理子页，而不是带有 tab 的任意内容脚本。
export function isWorkbenchAdmin(browser, sender, kind) {
  if (!sender || sender.id !== browser.runtime.id) return false;
  if (kind === 'batch') return !sender.frameId && ownPage(browser, sender.url, WORKBENCH_PAGE);
  const path = { dedup: 'dedup/dashboard/index.html', tabs: 'workbench/tabs.html', settings: 'options/settings.html' }[kind];
  return !!path && ownPage(browser, sender.url, path) && sender.frameId > 0 && ownPage(browser, sender.tab?.url, WORKBENCH_PAGE);
}

// 自己的管理页不算工作区来源，即使工作台和来源标签位于同一窗口。
export function isOwnTab(browser, tab) {
  return !!browser.runtime?.id && (tab.pendingUrl || tab.url || '').startsWith('chrome-extension://' + browser.runtime.id + '/');
}

// 图标仅激活；明确来自网页/旧设置入口的请求在宿主恢复后也能被正确的标签消费。
export function createWorkbenchOpener(browser) {
  let tail = Promise.resolve(); // 串行查找与创建，防止双击时两次查询都得到空列表。
  const serialize = fn => { const work = tail.then(fn); tail = work.catch(() => {}); return work; };
  const keyFor = tabId => 'workbench.intent.' + tabId;
  const open = (request = {}) => serialize(async () => {
    const { windowId, incognito = false, navigationIntent = false } = request;
    const context = { view: views.has(request.view) ? request.view : 'batch' };
    if (Number.isInteger(windowId) && windowId >= 0) context.windowId = windowId;
    if (typeof request.pikpakLocal === 'boolean') context.pikpakLocal = request.pikpakLocal;
    const tabs = (await browser.tabs.query({})).filter(tab => !!tab.incognito === !!incognito && ownPage(browser, tab.pendingUrl || tab.url, WORKBENCH_PAGE));
    const existing = tabs.find(tab => tab.windowId === windowId) || tabs[0];
    if (existing) {
      if (navigationIntent) await browser.storage.local.set({ [keyFor(existing.id)]: { ...context, createdAt: Date.now() } });
      await browser.tabs.update(existing.id, { active: true });
      await browser.windows.update(existing.windowId, { focused: true });
      // 重载中的管理页会在 ready 时主动读取；广播不携带任务数据，仅提示指定宿主取件。
      if (navigationIntent) browser.runtime.sendMessage({ type: 'workbench.context', tabId: existing.id }).catch(() => {});
      return { tabId: existing.id, reused: true };
    }
    const url = new URL(browser.runtime.getURL(WORKBENCH_PAGE));
    for (const [key, value] of Object.entries(context)) url.searchParams.set(key, String(value));
    const tab = await browser.tabs.create({ url: url.href, active: true, ...(context.windowId == null ? {} : { windowId: context.windowId }) });
    return { tabId: tab.id, reused: false };
  });
  open.takeContext = tabId => serialize(async () => {
    const key = keyFor(tabId), intent = (await browser.storage.local.get(key))[key];
    if (!intent) return null;
    await browser.storage.local.remove(key);
    if (Date.now() - intent.createdAt > 120000) return null; // 丢弃过期指令，不在以后复用的标签上切换视图。
    const { createdAt, ...context } = intent; return context;
  });
  open.forget = tabId => browser.storage.local.remove(keyFor(tabId));
  return open;
}
