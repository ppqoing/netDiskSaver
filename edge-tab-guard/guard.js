import { duplicateReason, indexDuplicates, isPageUrl, pageUrl } from './matching.js';

// 管理新标签页的检查与用户确认；注入浏览器接口以便验证真实生命周期规则。
export class TabGuard {
  // 初始化浏览器接口和串行队列；事件监听器应在 start 前注册。
  constructor(api, { basePath = '', stateKey = 'guardState', declarative = false, urlOnly = false, isIgnored = () => false, getSilentSession = () => null } = {}) {
    this.api = api; // Chrome/Edge 扩展接口。
    this.state = null; // 当前会话的创建顺序、检查标记和待确认信息。
    this.queue = Promise.resolve(); // 避免同时打开多页时交叉读写状态。
    this.creating = new Set(); // 初始化期间创建的页面不能被误当成已有页面。
    this.confirmUrl = api.runtime.getURL(basePath + 'confirm/confirm.html'); // 各入口只信任自己的确认页面。
    this.stateKey = stateKey; // 与快存业务或独立版的会话记录隔离。
    this.declarative = declarative; // 合并版由清单注册页内提示，无须额外脚本权限。
    this.urlOnly = urlOnly; // 综合插件按精确网址提醒和复核，独立版可保留自己的策略。
    this.isIgnored = isIgnored; // 按实际标签编号排除插件新建的临时任务页。
    this.getSilentSession = getSilentSession; // 只有合并版当前会话中明确开启后才可能静默关闭。
  }

  // 启动时登记已有页面，后台重启则恢复同一浏览器会话的记录。
  start() {
    return this.enqueue(async () => {});
  }

  // 所有事件按到达顺序执行，失败不阻塞后续事件，状态在每次操作后保存。
  enqueue(action) {
    const result = this.queue.then(async () => {
      if (!this.state) await this.restore();
      try {
        return await action();
      } finally {
        await this.save();
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  // 恢复会话状态，并清理已关闭的标签页和确认窗口。
  async restore() {
    const stored = await this.api.storage.session.get(this.stateKey); // 休眠前保存的会话。
    const tabs = await this.api.tabs.query({}); // 包含所有可见浏览器窗口。
    const liveIds = new Set(tabs.map(tab => tab.id)); // 恢复几百个标签亦只遍历一次。
    this.state = stored[this.stateKey] || { nextOrder: 1, records: {} };
    for (const tabId of Object.keys(this.state.records)) {
      if (!liveIds.has(Number(tabId))) delete this.state.records[tabId];
    }
    for (const tab of tabs) {
      if (!this.creating.has(tab.id) && !this.state.records[tab.id]) {
        this.state.records[tab.id] = { order: 0, watch: false, loadedUrl: null, prompt: null };
      }
    }
    for (const record of Object.values(this.state.records)) {
      if (!record.prompt) continue;
      if (this.urlOnly && record.prompt.newTab?.url !== record.prompt.oldTab?.url) { await this.finish(record); continue; }
      // 页内提示随原页面存在而保留，后台休眠不会销毁网页中的提示。
      if (Number.isInteger(record.prompt.hostTabId)) {
        if (!tabs.some((tab) => tab.id === record.prompt.hostTabId)) {
          record.prompt = null;
          record.watch = false;
        }
        continue;
      }
      // 弹窗可能在后台休眠时被关掉，按“保留”处理。
      const popup = tabs.find((tab) => tab.url === `${this.confirmUrl}#${record.prompt.token}`);
      if (popup) { record.prompt.windowId = popup.windowId; record.prompt.confirmTabId = popup.id; }
      else { record.prompt = null; record.watch = false; }
    }
  }

  // 只写内存会话存储，浏览器关闭后自动清除。
  save() {
    return this.api.storage.session.set({ [this.stateKey]: this.state });
  }

  // 接收新建事件；使用事件中的加载状态，避免队列积压时提前认定加载完成。
  created(tab) {
    return this.changedTabs([{ tab, created: true }]);
  }

  // 一批相邻事件按原顺序更新身份，只在末尾查询一次全部标签，避免扫描工作区时反复枚举。
  changedTabs(events) {
    for (const event of events) if (event.created) this.creating.add(event.tab.id);
    return this.enqueue(async () => {
      const activeByWindow = new Map(); // 同一波后台新页共用一次来源窗口活动页查询。
      const hosted = new Map(); // 仅实际有提示的来源页需要处理导航撤销。
      for (const record of Object.values(this.state.records)) {
        const id = record.prompt?.hostTabId;
        if (Number.isInteger(id)) { if (!hosted.has(id)) hosted.set(id, []); hosted.get(id).push(record); }
      }
      for (const event of events) {
        if (event.created) await this.registerTab(event.tab, activeByWindow);
        else await this.updateTab(event.id, event.change, event.tab, hosted);
      }
      if (Object.values(this.state.records).some(r => r.watch && !r.prompt)) await this.inspect();
    });
  }

  // 新标签记录创建顺序；不依赖浏览器分配的数字大小判断新旧。
  async registerTab(tab, activeByWindow) {
      // 右键、中键打开的后台页优先使用 opener；Edge 未提供时取同窗口原活动页。
      let sourceTabId = tab.openerTabId ?? null;
      if (sourceTabId === null && tab.active === false && !this.isIgnored(tab.id)) {
        if (!activeByWindow.has(tab.windowId)) activeByWindow.set(tab.windowId, await this.api.tabs.query({ active: true, windowId: tab.windowId }));
        const tabs = activeByWindow.get(tab.windowId);
        sourceTabId = tabs.find((item) => item.id !== tab.id && item.active
          && item.windowId === tab.windowId)?.id ?? null;
      }
      const silentSession = this.getSilentSession(); // 绑定创建时的授权，不追溯到其他旧标签。
      this.state.records[tab.id] = {
        order: this.state.nextOrder++,
        ...(silentSession && !tab.discarded && tab.status !== 'unloaded' ? { silentSession } : {}),
        watch: !this.isIgnored(tab.id) && !pageUrl(tab).startsWith(this.api.runtime.getURL('')),
        loadedUrl: tab.status === 'complete' && isPageUrl(tab.url) ? tab.url : null,
        prompt: null,
        sourceTabId,
      };
      this.creating.delete(tab.id);
  }

  // 首次页面加载完成后检查；标题可延迟更新，再次导航则结束本次检查。
  updated(tabId, change, eventTab) {
    return this.changedTabs([{ id: tabId, change, tab: eventTab }]);
  }

  // 沿用事件当时的页面状态；重定向或宿主导航会撤回旧提示。
  async updateTab(tabId, change, eventTab, hosted) {
      const record = this.state.records[tabId]; // 仅新建且尚未处理的页能触发提示。
      const tab = eventTab || await this.api.tabs.get(tabId).catch(() => null);
      if (!record || !tab) return;
      // 原页面导航后提示已无可靠展示位置，本次按保留处理。
      if (change.status === 'loading' || change.url) {
        for (const candidate of hosted.get(tabId) || []) {
          if (candidate.prompt?.hostTabId === tabId) await this.finish(candidate);
        }
      }
      if (record.watch && record.loadedUrl
        && (change.status === 'loading' || (change.url && change.url !== record.loadedUrl))) {
        await this.finish(record);
      }
      // 加载期间发生重定向时，撤销旧网址对应的提示，防止误关跳转后的页面。
      if (record.prompt && isPageUrl(pageUrl(tab)) && record.prompt.newTab.url !== pageUrl(tab)) {
        await this.finish(record);
      }
      if (record.watch && !record.loadedUrl && tab.status === 'complete' && isPageUrl(tab.url)) {
        record.loadedUrl = tab.url;
      }
  }

  // 读取一次当前标签页列表，按创建顺序为未处理的新页面寻找重复项。
  async inspect() {
    const tabs = await this.api.tabs.query({}); // 实时网页信息作为匹配依据。
    // 工作区恢复的标签可能稍后才可查询；未收到创建事件的可见标签视为已有页。
    for (const tab of tabs) {
      if (!this.state.records[tab.id] && !this.creating.has(tab.id)) {
        this.state.records[tab.id] = { order: 0, watch: false, loadedUrl: null, prompt: null };
      }
    }
    const findMatch = indexDuplicates(tabs, this.state.records, this.isIgnored,this.urlOnly);
    for (const tab of tabs) {
      const record = this.state.records[tab.id]; // 该页面的生命周期记录。
      if (!record?.watch || record.prompt || !isPageUrl(pageUrl(tab)) || this.isIgnored(tab.id)) continue;
      const silent = !!record.silentSession && record.silentSession === this.getSilentSession();
      const match = findMatch(tab, silent); // 提醒按原顺序，静默时优先完整网址。
      if (!match) continue;
      if (silent && match.reason !== 'title') {
        // 尚在跳转时不根据 pendingUrl 关页；后续导航事件会用真实网址重新判断。
        if (tab.pendingUrl || match.tab.pendingUrl) continue;
        await this.closeSilentCopy(record, tab, match.tab);
        continue;
      }
      record.prompt = {
        token: crypto.randomUUID(), windowId: null, hostTabId: null, tabId: tab.id,
        newTab: { url: pageUrl(tab), title: tab.title || '' },
        oldTab: { id: match.tab.id, url: pageUrl(match.tab), title: match.tab.title || '' },
        reason: match.reason,
      };
      // 先持久化令牌，确保确认页启动时已经能读取对应数据。
      await this.save();
      try {
        // Edge/Chrome 有时在创建事件之后才补全 opener；实时来源优先于当时猜测的活动页。
        if (await this.showInSource(record, tab, tab.openerTabId ?? record.sourceTabId)) continue;
        if (this.declarative && tab.incognito) {
          // 跨隐私模式的扩展确认页不可用；只在本隐私页内提示，无法展示则保留。
          if (tab.status !== 'complete' || tab.pendingUrl) { record.prompt = null; continue; }
          if (!await this.showInSource(record, tab, tab.id)) await this.finish(record);
          continue;
        }
        const popup = await this.api.windows.create({
          url: `${this.confirmUrl}#${record.prompt.token}`, type: 'popup',
          width: 600, height: 570, focused: true, incognito: Boolean(tab.incognito),
        });
        record.prompt.windowId = popup.id;
        record.prompt.confirmTabId = popup.tabs?.[0]?.id;
      } catch (error) {
        record.prompt = null;
        throw error;
      }
    }
  }

  // 静默时重读两页，确认网址和窗口身份未变，只删除新副本且不关闭整个窗口。
  async closeSilentCopy(record, snapshot, original) {
    record.watch = false; // 即便浏览器拒绝关闭也不反复尝试。
    const url = snapshot.url, currentSession = record.silentSession;
    try {
      if (snapshot.windowId !== original.windowId) {
        const siblings = await this.api.tabs.query({ windowId: snapshot.windowId });
        if (!siblings.some(tab => tab.windowId === snapshot.windowId && tab.id !== snapshot.id &&
          !this.isIgnored(tab.id) && !pageUrl(tab).startsWith(this.confirmUrl + '#'))) return;
      }
      const [copy, keeper] = await Promise.all([this.api.tabs.get(snapshot.id), this.api.tabs.get(original.id)]);
      if (!currentSession || currentSession !== this.getSilentSession() || !isPageUrl(url)
        || !copy || !keeper || copy.id !== snapshot.id || keeper.id !== original.id || copy.id === keeper.id
        || copy.windowId !== snapshot.windowId || keeper.windowId !== original.windowId || !!copy.incognito !== !!keeper.incognito
        || copy.pinned || copy.discarded || this.isIgnored(copy.id) || this.isIgnored(keeper.id)
        || copy.pendingUrl || keeper.pendingUrl || copy.url !== url || keeper.url !== url) return;
      await this.api.tabs.remove(copy.id);
    } catch { /* 页已关闭、移动或权限发生变化，保留剩余标签。 */ }
  }

  // 按需向原页面注入隔离的确认界面；特殊页面或权限不足时由调用方使用独立窗口。
  async showInSource(record, newTab, sourceId) {
    if (!Number.isInteger(sourceId) || this.isIgnored(sourceId)) return false;
    const source = await this.api.tabs.get(sourceId).catch(() => null); // 打开链接的原页面。
    if (!source || !isPageUrl(source.url) || source.pendingUrl
      || Boolean(source.incognito) !== Boolean(newTab.incognito)) return false;
    try {
      if (!this.declarative) await this.api.scripting.executeScript({ target: { tabId: source.id }, files: ['page-prompt.js'], injectImmediately: true });
      record.prompt.hostTabId = source.id;
      await this.save();
      const response = await this.api.tabs.sendMessage(source.id,
        { type: 'show-prompt', prompt: record.prompt, privateSurface: this.declarative }, { frameId: 0 });
      if (response?.shown) return true;
    } catch {
      // 浏览器内置页、扩展商店或用户禁用网站访问时无法注入，继续走独立提示。
    }
    record.prompt.hostTabId = null;
    return false;
  }

  // 完成本次检查；保留决定与关闭按钮都会调用，关闭弹窗失败不改变网页。
  async finish(record, closePopup = true) {
    const windowId = record.prompt?.windowId; // 只移除本插件为本次确认创建的窗口。
    const prompt = record.prompt; // 页内提示需要通知原页面移除。
    record.watch = false;
    record.prompt = null;
    if (Number.isInteger(prompt?.hostTabId)) {
      await this.api.tabs.sendMessage(prompt.hostTabId,
        { type: 'dismiss-prompt', token: prompt.token }, { frameId: 0 }).catch(() => {});
    }
    if (closePopup && Number.isInteger(windowId)) {
      if (this.declarative) {
        // 用户可能移动标签进出确认窗，只关闭身份与令牌地址均相符的提示标签。
        const candidates = Number.isInteger(prompt.confirmTabId)
          ? [await this.api.tabs.get(prompt.confirmTabId).catch(() => null)]
          : await this.api.tabs.query({ windowId }).catch(() => []);
        const page = candidates.find(tab => tab && pageUrl(tab) === this.confirmUrl + '#' + prompt.token);
        if (page) await this.api.tabs.remove(page.id).catch(() => {});
      } else await this.api.windows.remove(windowId).catch(() => {});
    }
  }

  // 查找令牌对应的记录，防止失效确认页操作其它标签页。
  findPrompt(token) {
    return Object.values(this.state.records).find((record) => record.prompt?.token === token);
  }

  // 向确认页提供纯文本信息，不向页面注入脚本。
  getPrompt(token) {
    return this.enqueue(async () => this.findPrompt(token)?.prompt || null);
  }

  // 用户明确点击关闭才删除新页；操作前重新获取两个页面并验证身份。
  decide(token, choice, senderTabId = null) {
    return this.enqueue(async () => {
      const record = this.findPrompt(token); // 该令牌仅授权一次决定。
      if (!record || !['keep', 'close'].includes(choice)
        || (record.prompt.hostTabId ?? null) !== senderTabId) {
        return { ok: false, error: '这条提示已失效，页面已保留。' };
      }
      if (choice === 'keep') {
        await this.finish(record);
        return { ok: true };
      }
      const prompt = record.prompt; // 用户实际看到的新旧页面快照。
      const newTab = await this.api.tabs.get(prompt.tabId).catch(() => null);
      const oldTab = await this.api.tabs.get(prompt.oldTab.id).catch(() => null);
      if (!newTab || !oldTab || this.isIgnored(newTab.id) || this.isIgnored(oldTab.id)
        || pageUrl(newTab) !== prompt.newTab.url || pageUrl(oldTab) !== prompt.oldTab.url
        || (prompt.reason === 'title' && (newTab.title || '') !== prompt.newTab.title)
        || !duplicateReason(newTab, oldTab,this.urlOnly)) {
        await this.finish(record, false);
        return { ok: false, error: '页面已经变化或已有页面已关闭，已保留新标签页。' };
      }
      await this.api.tabs.remove(prompt.tabId);
      await this.finish(record);
      // 所有确认方式都只关闭新页和提示，不主动切换活动标签或浏览器窗口。
      return { ok: true };
    });
  }

  // 用户手动关闭新页时撤销对应弹窗，并删除无需继续保留的记录。
  removed(tabId) {
    return this.removedMany([tabId]);
  }

  // 用户批量关页时，只清理一次会话表；已失去来源或参照页的提醒按保留处理。
  removedMany(tabIds) {
    return this.enqueue(async () => {
      const removed = new Set(tabIds);
      for (const id of removed) {
        const record = this.state.records[id];
        if (record?.prompt) await this.finish(record);
        delete this.state.records[id];
      }
      for (const candidate of Object.values(this.state.records)) {
        const prompt = candidate.prompt;
        if (prompt && (removed.has(prompt.hostTabId) || removed.has(prompt.oldTab.id) || removed.has(prompt.confirmTabId))) await this.finish(candidate);
      }
    });
  }

  // 浏览器用新编号替换休眠或预渲染标签时迁移其身份。
  replaced(addedTabId, removedTabId) {
    return this.enqueue(async () => {
      const previous = this.state.records[removedTabId]; // 原编号对应的创建顺序和确认状态。
      if (previous) {
        this.state.records[addedTabId] = previous;
        delete this.state.records[removedTabId];
      }
      for (const record of Object.values(this.state.records)) {
        if (record.sourceTabId === removedTabId) record.sourceTabId = addedTabId;
        if (record.prompt?.hostTabId === removedTabId) await this.finish(record);
        if (record.prompt?.oldTab.id === removedTabId) record.prompt.oldTab.id = addedTabId;
        if (record.prompt?.tabId === removedTabId) record.prompt.tabId = addedTabId;
      }
      await this.inspect();
    });
  }

  // 直接关掉确认窗口相当于保留新页，避免下一次标题更新重复打扰。
  windowRemoved(windowId) {
    return this.enqueue(async () => {
      for (const record of Object.values(this.state.records)) {
        if (record.prompt?.windowId === windowId) await this.finish(record, false);
      }
    });
  }
}
