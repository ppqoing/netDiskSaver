import { TabGuard } from '../edge-tab-guard/guard.js';
import { isPageUrl } from '../edge-tab-guard/matching.js';
import { isWorkbenchAdmin } from './navigation.js';
import { closeDuplicateTabs, scanDuplicateTabs } from './tab-cleanup.js';

const PREF = 'workbench.tabGuard.enabled', STATE = 'workbench.tabGuard.session', TEMP = 'workbench.tabGuard.temporary';
const SILENT = 'workbench.tabGuard.silentSession'; // 只在浏览器会话内保存本次授权标记，不写入长期偏好。
const denied = () => ({ ok: false, error: '此操作只能从对应的工作台或本次提示发起' });

// 统一后台的适配层：实时提醒与手动批量清理共享排除名单，但两者的开关、匹配规则独立。
export function createWorkbenchTabGuard(api) {
  const available = !!api.storage?.session?.set, temporary = new Set(), creating = new Set();
  let guard, enabled, silentSession, timer, events = [], tempWrites = Promise.resolve();
  const ready = (async () => {
    const [pref, saved, silent] = await Promise.all([api.storage.local.get(PREF), api.storage.session?.get(TEMP), api.storage.session?.get(SILENT)]);
    enabled = available && pref?.[PREF] !== false; // 未配置时默认提醒，保留旧版明确保存的“关闭”。
    silentSession = enabled && typeof silent?.[SILENT] === 'string' ? silent[SILENT] : null;
    for (const id of saved?.[TEMP] || []) temporary.add(id);
  })().catch(error => { enabled = false; console.warn('[重复标签页] 读取设置失败', error.message); });
  let tail = ready; // 浏览器事件、开关与人工决定串行，关闭开关后旧决定不能再关页。
  const enqueue = fn => { const job = tail.then(fn); tail = job.catch(error => console.warn('[重复标签页]', error.message)); return job; };
  const core = () => guard ||= new TabGuard(api, { basePath: 'edge-tab-guard/', stateKey: STATE, declarative: true, urlOnly:true,
    isIgnored: id => temporary.has(id), getSilentSession: () => silentSession });
  const settings = () => ({ ok: true, enabled, available, silent: !!silentSession }); // 两个控件总是展示同一份已确认的状态。
  // 每次重新启用生成新标记，旧标签即使稍后才加载也没有本次自动关闭的授权。
  async function setSilent(value) {
    if (typeof value !== 'boolean' || (value && (!available || !enabled))) return { ok: false, error: '请先开启重复标签页提醒' };
    if (value && !silentSession) {
      const token = crypto.randomUUID(); await api.storage.session.set({ [SILENT]: token }); silentSession = token;
    } else if (!value && silentSession) {
      silentSession = null; await api.storage.session.remove(SILENT);
    }
    return settings();
  }
  // 只为后台临时补扫保留数字编号，不记录扫描网页的网址；与实时提醒开关无关。
  function saveTemporary() {
    const write = tempWrites.then(() => temporary.size ? api.storage.session?.set({ [TEMP]: [...temporary] }) : api.storage.session?.remove(TEMP));
    tempWrites = write.catch(() => {}); return write;
  }
  function createTemporaryTab(options) {
    const job = (async () => {
      await ready;
      const tab = await api.tabs.create(options);
      if (Number.isInteger(tab?.id)) {
        temporary.add(tab.id); await saveTemporary().catch(error => console.warn('[临时标签登记]', error.message));
      }
      return tab;
    })();
    creating.add(job); const done = () => creating.delete(job); job.then(done, done); return job;
  }
  // 合并短时间内的创建/加载事件；遇到关闭或替换时先结算前序事件，保留浏览器顺序。
  function flush() {
    clearTimeout(timer); timer = null;
    if (!events.length) return tail;
    const batch = events; events = [];
    return enqueue(async () => {
      await Promise.allSettled([...creating]);
      let changes = [], removals = [];
      const apply = async () => { if (changes.length) { await core().changedTabs(changes); changes = []; } };
      const applyRemovals = async () => {
        if (!removals.length) return;
        if (enabled) await core().removedMany(removals);
        let dirty = false;
        for (const id of removals) if (temporary.delete(id)) dirty = true;
        if (dirty) await saveTemporary();
        removals = [];
      };
      for (const event of batch) {
        if (event.kind === 'removed') { await apply(); removals.push(event.id); continue; }
        await applyRemovals();
        if ('change' in event || event.created) { if (enabled) changes.push(event); continue; }
        await apply();
        if (event.kind === 'replaced' && temporary.delete(event.old)) { temporary.add(event.id); await saveTemporary(); }
        if (enabled) {
          if (event.kind === 'replaced') await core().replaced(event.id, event.old);
          else {
            if (event.hasWindows && !await event.hasWindows) await setSilent(false);
            await core().windowRemoved(event.id);
          }
        }
      }
      await apply(); await applyRemovals();
    });
  }
  function onEvent(event) {
    if (enabled === false && !creating.size && !(event.kind && temporary.has(event.old ?? event.id))) return;
    events.push(event);
    if (!timer) timer = setTimeout(flush, 30);
  }
  api.tabs.onCreated?.addListener(tab => onEvent({ created: true, tab }));
  api.tabs.onUpdated?.addListener((id, change, tab) => {
    if ('url' in change || 'status' in change) onEvent({ id, change, tab });
  });
  api.tabs.onRemoved?.addListener(id => onEvent({ kind: 'removed', id }));
  api.tabs.onReplaced?.addListener((id, old) => onEvent({ kind: 'replaced', id, old }));
  api.windows?.onRemoved?.addListener(id => {
    // Edge 允许最后一个窗口关闭后继续驻留；立即查询以免稍后重开的窗口被误算入原会话。
    const hasWindows = silentSession !== null && api.windows.getAll
      ? api.windows.getAll({ windowTypes: ['normal'] }).then(wins => wins.length > 0, () => false) : null;
    onEvent({ kind: 'window', id, hasWindows });
  });
  api.runtime.onStartup?.addListener(() => enqueue(() => setSilent(false))); // 真正启动浏览器时关闭；后台普通休眠唤醒不会触发。

  // 开启时以所有现有页为基线；关闭只撤回提示并清空会话记录，始终保留真实网页。
  async function setEnabled(value) {
    if (typeof value !== 'boolean' || (value && !available)) return { ok: false, error: '当前浏览器不支持会话存储，请更新后再启用' };
    if (value !== enabled) {
      if (value) { await core().start(); await api.storage.local.set({ [PREF]: true }); enabled = true; }
      else {
        await setSilent(false);
        await core().enqueue(async () => {
          for (const record of Object.values(guard.state.records)) if (record.prompt) await guard.finish(record);
        });
        await api.storage.session.remove(STATE); await api.storage.local.set({ [PREF]: false }); enabled = false; guard = null;
      }
    }
    return settings();
  }

  // 消息按来源分权：设置页能切开关，清理页能预览/关闭，内容脚本只能回复自己的令牌。
  function route(message, sender) {
    flush();
    return enqueue(async () => {
      const type = message.type;
      if (['tabGuard.getSettings', 'tabGuard.setEnabled', 'tabGuard.setSilent'].includes(type)) {
        if (!isWorkbenchAdmin(api, sender, 'settings')) return denied();
        if (type === 'tabGuard.setSilent') return setSilent(message.enabled);
        return type === 'tabGuard.setEnabled' ? setEnabled(message.enabled) : settings();
      }
      if (type.startsWith('tabGuard.')) {
        if (!isWorkbenchAdmin(api, sender, 'tabs')) return denied();
        const context = { incognito: !!sender.tab.incognito, isTemporary: id => temporary.has(id) };
        await Promise.allSettled([...creating]);
        if (type === 'tabGuard.windows') {
          const windows = (await api.windows.getAll({ windowTypes: ['normal'], populate: true })).filter(w => !!w.incognito === context.incognito);
          return { ok: true, current: sender.tab.windowId, windows: windows.map(w => ({ id: w.id, count: w.tabs.length,
            title: w.tabs.find(t => t.active)?.title || '' })) };
        }
        if (type === 'tabGuard.scan') return { ok: true, groups: await scanDuplicateTabs(api, message.windowId, context) };
        if (type === 'tabGuard.closeSelected') return { ok: true, ...await closeDuplicateTabs(api, message.windowId, message.picks, context) };
        return denied();
      }
      if (!enabled || sender?.id !== api.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
        || typeof message.token !== 'string' || !message.token) return denied();
      const engine = core(), confirm = sender.url === engine.confirmUrl + '#' + message.token;
      const prompt = await engine.getPrompt(message.token);
      if (!prompt || (confirm ? prompt.hostTabId != null || prompt.windowId !== sender.tab.windowId
        || (Number.isInteger(prompt.confirmTabId) && prompt.confirmTabId !== sender.tab.id)
        : prompt.hostTabId !== sender.tab.id || !isPageUrl(sender.url))) return denied();
      if (type === 'get-prompt') return confirm ? prompt : denied();
      return type === 'decide' ? engine.decide(message.token, message.choice, confirm ? null : sender.tab.id) : denied();
    });
  }
  return { route, createTemporaryTab, idle: flush };
}
