const RESCAN_HINT = '请点击“重新扫描此页”'; // 定位失败时引导用户重试，新入口会自动打开临时来源页。

// 解析手动重扫允许的网页地址；扩展页、空地址和损坏地址都不能成为来源。
function parseHttpUrl(address) {
  try {
    const value = new URL(String(address || ''));
    return /^https?:$/i.test(value.protocol) ? value : null;
  } catch {
    return null;
  }
}

// 前端路由片段代表另一份页面内容，不能像普通页内锚点一样忽略。
function isContentRoute(hash) {
  return /^#!?\//.test(hash || '');
}

// 比较手动重扫的页面身份：精确匹配协议、主机、路径和查询，只忽略普通锚点。
export function sameManualUrl(leftAddress, rightAddress) {
  const left = parseHttpUrl(leftAddress), right = parseHttpUrl(rightAddress);
  if (!left || !right || left.origin !== right.origin || left.pathname !== right.pathname || left.search !== right.search) return false;
  return !(isContentRoute(left.hash) || isContentRoute(right.hash)) || left.hash === right.hash;
}

// pendingUrl 表示浏览器即将提交的地址，存在时必须优先于已经显示的旧地址。
function effectiveUrl(tab) {
  return tab?.pendingUrl || tab?.url || '';
}

// 排除当前扩展自己的管理页，避免全窗口回退时把工作台当成来源页。
function isOwnExtensionTab(browser, tab) {
  const id = browser?.runtime?.id;
  const address = effectiveUrl(tab);
  return typeof id === 'string' && address.startsWith(`chrome-extension://${id}/`);
}

// 从浏览器标签快照中筛出同隐私模式、同页面身份且未被其他来源占用的真实网页标签。
function matchingTabs(browser, tabs, page, incognito, excludedTabIds) {
  return (Array.isArray(tabs) ? tabs : []).filter(tab => !isOwnExtensionTab(browser, tab) &&
    !excludedTabIds?.has(tab.id) && !!tab.incognito === !!incognito && sameManualUrl(effectiveUrl(tab), page.url));
}

// 只把窗口已经消失的查询错误转换为全窗口回退；权限等真实错误必须原样抛出。
function isMissingWindowError(error) {
  return /(?:No window with id|Invalid window ID)/i.test(String(error?.message || error));
}

// 返回候选标签编号，显式打开的标签和原绑定标签都跳过普通唯一性歧义检查。
function findById(tabs, id) {
  return Number.isInteger(id) && id >= 0 ? tabs.find(tab => tab.id === id) : undefined;
}

// 只为真实存在的优先编号查询全窗口，避免普通原窗口唯一场景扫描无关窗口。
async function findPreferredTab(id, originalTabs, queryAll) {
  if (!Number.isInteger(id) || id < 0) return undefined;
  return findById(originalTabs, id) || findById(await queryAll(), id);
}

// 创建带扫描阶段标记的定位错误，让上层保留“需重新扫描”而不是误报普通失败。
function sourceError(message, scanIssue) {
  return Object.assign(new Error(`${message}，${RESCAN_HINT}`), { scanIssue });
}

// 解析手动重扫实际使用的标签；全程只读查询，不创建、聚焦、刷新或触发购买。
export async function resolveManualSource(browser, page, { incognito = false, openedTabId, excludedTabIds } = {}) {
  if (!page || !parseHttpUrl(page.url)) throw sourceError('原页面网址不支持手动重扫', 'tab_missing');

  let originalTabs = [];
  const hasWindow = Number.isInteger(page.windowId) && page.windowId >= 0;
  if (hasWindow) {
    try {
      originalTabs = matchingTabs(browser, await browser.tabs.query({ windowId: page.windowId }), page, incognito, excludedTabIds);
    } catch (error) {
      if (!isMissingWindowError(error)) throw error;
      // 旧窗口关闭时不能调用 windows.get 或打开新标签，只能继续全窗口标签查询。
    }
  }

  let allTabs;
  const queryAll = async () => {
    if (!allTabs) allTabs = matchingTabs(browser, await browser.tabs.query({}), page, incognito, excludedTabIds);
    return allTabs;
  };

  // 组卡明确打开并确认过的标签拥有最高优先级，即使它已经迁移到别的窗口。
  const opened = await findPreferredTab(openedTabId, originalTabs, queryAll);
  if (opened) return opened;

  // 原绑定编号仍然可靠时优先沿用，避免同址标签之间发生误选。
  const bound = await findPreferredTab(page.tabId, originalTabs, queryAll);
  if (bound) return bound;

  // 原窗口只有一个同址标签时优先使用它；多个同址标签必须让用户重新确认。
  if (originalTabs.length === 1) return originalTabs[0];
  if (originalTabs.length > 1) throw sourceError('原窗口有多个相同网址的标签', 'tab_ambiguous');

  const matches = await queryAll();
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw sourceError('所有窗口有多个相同网址的标签', 'tab_ambiguous');
  throw sourceError('未找到与原页面相同的网址标签', 'tab_missing');
}

// 判断工作台窗口编号是否可信；不能用当前焦点窗口或批次旧窗口替代它。
function validWindowId(windowId) {
  return Number.isInteger(windowId) && windowId >= 0;
}

// 判断浏览器刚创建标签时的占位地址；占位本身不代表用户导航或接管。
function isInitialPlaceholder(address) {
  return !address || /^about:blank$/i.test(address);
}

// 创建可安全回收的临时页；只要用户碰过、移动过或导航离开，就永久保留该页。
function createTemporaryRelease(browser, page, createdTab, managerWindowId, initialAddress, initialPendingUrl) {
  let committed = sameManualUrl(initialAddress, page.url);
  let preserve = !!createdTab.active || createdTab.windowId !== managerWindowId ||
    (!isInitialPlaceholder(initialAddress) && !committed) ||
    (!!initialPendingUrl && !isInitialPlaceholder(initialPendingUrl) && !sameManualUrl(initialPendingUrl, page.url));
  let finished = false;
  const handlers = [];
  const add = (event, handler) => {
    if (!event?.addListener) return;
    event.addListener(handler); handlers.push([event, handler]);
  };
  const removeListeners = () => {
    for (const [event, handler] of handlers) event.removeListener?.(handler);
    handlers.length = 0;
  };
  const onActivated = info => { if (info?.tabId === createdTab.id) preserve = true; };
  const onUpdated = (tabId, changeInfo, tab) => {
    if (tabId !== createdTab.id) return;
    if (Number.isInteger(changeInfo?.windowId) && changeInfo.windowId !== managerWindowId) preserve = true;
    if (Number.isInteger(tab?.windowId) && tab.windowId !== managerWindowId) preserve = true;
    const address = changeInfo?.url || tab?.url || '';
    const pending = tab?.pendingUrl || '';
    if (isInitialPlaceholder(address)) {
      if (committed) preserve = true;
    } else if (sameManualUrl(address, page.url)) committed = true;
    else preserve = true;
    if (pending && !isInitialPlaceholder(pending) && !sameManualUrl(pending, page.url)) preserve = true;
  };
  const onDetached = tabId => { if (tabId === createdTab.id) preserve = true; };
  const onAttached = tabId => { if (tabId === createdTab.id) preserve = true; };
  add(browser.tabs.onActivated, onActivated);
  add(browser.tabs.onUpdated, onUpdated);
  add(browser.tabs.onDetached, onDetached);
  add(browser.tabs.onAttached, onAttached);

  // 释放临时页；任何读取、身份变化或 remove 失败都只返回 false，不影响扫描结果。
  return async function release() {
    if (finished) return false;
    finished = true;
    try {
      if (preserve) return false;
      const current = await browser.tabs.get(createdTab.id);
      if (!current || current.id !== createdTab.id || current.windowId !== managerWindowId || current.active) return false;
      const pending = current.pendingUrl || '';
      const visible = current.url;
      if (isInitialPlaceholder(visible)) {
        if (committed) return false;
        if (pending && !isInitialPlaceholder(pending) && !sameManualUrl(pending, page.url)) return false;
      } else if (!sameManualUrl(visible, page.url)) return false;
      else committed = true;
      if (pending && !isInitialPlaceholder(pending) && !sameManualUrl(pending, page.url)) return false;
      if (preserve) return false;
      await browser.tabs.remove(createdTab.id);
      return true;
    } catch {
      return false;
    } finally {
      removeListeners();
    }
  };
}

// 手动重扫来源获取入口：先复用安全候选，找不到时在当前工作台窗口后台打开临时页。
export async function acquireManualSource(browser, page, { incognito = false, openedTabId, managerWindowId, excludedTabIds, createTemporaryTab } = {}) {
  if (!page || !parseHttpUrl(page.url)) throw sourceError('原页面网址不支持手动重扫', 'tab_missing');
  try {
    const tab = await resolveManualSource(browser, page, { incognito, openedTabId, excludedTabIds });
    return { tab };
  } catch (error) {
    if (!['tab_missing', 'tab_ambiguous'].includes(error?.scanIssue)) throw error;
  }
  if (!validWindowId(managerWindowId) || !browser?.windows?.get) throw new Error('无法确定当前工作台窗口，未创建临时页');
  let managerWindow;
  try {
    managerWindow = await browser.windows.get(managerWindowId);
  } catch (error) {
    throw new Error(`无法访问当前工作台窗口，未创建临时页：${error.message}`);
  }
  if (!managerWindow || managerWindow.id !== managerWindowId || managerWindow.type !== 'normal' ||
      typeof managerWindow.incognito !== 'boolean' || managerWindow.incognito !== !!incognito) {
    throw new Error('当前工作台窗口不可用或隐私模式不一致，未创建临时页');
  }
  if (!browser.tabs?.create) throw new Error('浏览器不支持创建临时页');
  const options = { url: page.url, active: false, windowId: managerWindowId }; // 只给插件专门创建的补扫标签登记保护。
  const created = await (createTemporaryTab ? createTemporaryTab(options) : browser.tabs.create(options));
  if (!created || !Number.isInteger(created.id)) throw new Error('浏览器未返回临时标签编号，未继续扫描');
  const initialAddress = created.url || '';
  const initialPendingUrl = created.pendingUrl || '';
  const tab = { ...created, windowId: Number.isInteger(created.windowId) ? created.windowId : managerWindowId, url: page.url };
  if (created.pendingUrl !== undefined && parseHttpUrl(created.pendingUrl)) tab.pendingUrl = created.pendingUrl;
  return { tab, release: createTemporaryRelease(browser, page, tab, managerWindowId, initialAddress, initialPendingUrl) };
}
