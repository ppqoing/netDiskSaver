import { borrowPurchaseActivation } from './purchase-activation.js';
import { isMissingTabError } from './tab-scanner.js';

// 只比对指定窗口、浏览模式和完整网址；即将导航的新地址优先，不能误用旧页面。
function matchesPage(tab, windowId, url, incognito) {
  return tab?.windowId === windowId && !!tab.incognito === incognito && (tab.pendingUrl || tab.url) === url;
}

// 原窗口内沿用已绑定标签优先的规则。仅在零匹配时读工作台选定的一个普通窗口，不改写批次。
async function locateProbeTab(browser, page, selectedWindowId, incognito) {
  const validId = id => Number.isInteger(id) && id >= 0; // 排除“当前窗口”等特殊值。
  const missingWindow = error => /^(?:No window with id:|Invalid window ID:)\s*\d+\.?$/i.test(error.message); // 不能把权限错误当作窗口已关闭。
  let original = []; // 关闭旧窗口可能返回空列表，也可能抛出窗口不存在错误。
  if (validId(page.windowId)) {
    try { original = (await browser.tabs.query({ windowId: page.windowId })).filter(tab => matchesPage(tab, page.windowId, page.url, incognito)); }
    catch (error) { if (!missingWindow(error)) throw error; }
  }
  const bound = original.find(tab => tab.id === page.tabId) || (original.length === 1 && original[0]);
  if (bound) return { tab: bound, label: '原窗口 ' + page.windowId };
  if (original.length) throw new Error('原窗口有多个相同原帖，未选择标签');
  if (!validId(selectedWindowId)) throw new Error('原窗口未找到该原帖，请在工作台顶部选择原帖所在的目标窗口后再检测');

  let selected; // 用指定窗口自己的标签清单定位，不搜索其他窗口，也不激活或新开标签。
  try { selected = await browser.windows.get(selectedWindowId, { populate: true }); }
  catch (error) {
    if (!missingWindow(error)) throw error;
    throw new Error('选定窗口已关闭，请刷新窗口列表后重新选择');
  }
  if (selected.id !== selectedWindowId || selected.type !== 'normal' || selected.alwaysOnTop || !!selected.incognito !== incognito)
    throw new Error('请选择与工作台浏览模式一致的普通窗口');
  const label = '选定窗口 ' + selectedWindowId;
  const matches = selected.tabs.filter(tab => matchesPage(tab, selectedWindowId, page.url, incognito));
  if (!matches.length) throw new Error(label + ' 未找到完整网址相同的原帖，请核对目标窗口和网址');
  if (matches.length > 1) throw new Error(label + ' 有多个完整网址相同的标签，仅保留一个再检测');
  return { tab: matches[0], label: label + '（临时定位，未重绑）' };
}

// 将定位结果写入成功或错误提示；不把临时窗口、标签编号写回批次。
export async function probeOriginalPage(browser, page, selectedWindowId, incognito = false) {
  const { tab, label } = await locateProbeTab(browser, page, selectedWindowId, incognito);
  try {
    const report = await readDialog(browser, page, tab, incognito);
    return { ready: report.ready, text: (label + '：' + report.text).slice(0, 480), at: new Date().toISOString() };
  } catch (error) { throw new Error(label + '：' + error.message); }
}

// 只在已定位的主框架检查；休眠页临时激活以唤醒，已加载页面不刷新，不发送购买指令。
async function readDialog(browser, page, tab, incognito) {
  const windowId = tab.windowId; // 唤醒后也固定实际窗口，不能跟随用户移动到其他窗口。
  const same = current => matchesPage(current, windowId, page.url, incognito);
  const sleeping = current => current.discarded || current.frozen || current.status === 'unloaded';
  const needsWake = sleeping(tab); // 只唤醒本次选定原帖，保留已加载弹窗的现场。
  if (!/^https?:\/\//i.test(page.url)) throw new Error('原帖不支持检测');
  const target = { frameId: 0 }; // 绝不把诊断送到站点子框架。
  async function bounded(operation, ms, reason) {
    let timer;
    try { return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(reason)), ms); })]); }
    finally { clearTimeout(timer); }
  }
  let lease; // 复用购买流程的活动页归还保护，但诊断不进入任何交易代码。
  try {
    if (needsWake) {
      const deadline = Date.now() + 30000; // 唤醒和加载共用上限，不能无限等一个休眠页。
      lease = await borrowPurchaseActivation(browser, tab, deadline);
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('原帖唤醒或加载超时；未打开购买入口');
        tab = await bounded(browser.tabs.get(tab.id).catch(async error => {
          if (!isMissingTabError(error.message)) throw error;
          // Edge 唤醒时可能换号；只接管同一窗口里完整网址相同的唯一标签。
          const matches = (await browser.tabs.query({ windowId })).filter(same);
          if (matches.length !== 1) throw new Error('唤醒后原帖不存在或有多个匹配，检测已停止');
          return matches[0];
        }), remaining, '原帖唤醒或加载超时；未打开购买入口');
        if (!same(tab)) throw new Error('唤醒期间原帖移动或换页，检测已停止');
        if (!sleeping(tab) && !tab.pendingUrl && tab.status === 'complete') break;
        await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
      }
    }
    if (tab.status !== 'complete') throw new Error('原帖还未加载完成，请稍后再检测');
    return await inspectDialog();
  } finally { await lease?.release(); }

  // 唤醒完成后重新握手，只把检测结果绑定到这个新文档；不沿用休眠前的身份。
  async function inspectDialog() {
    const oldScript = '原标签没有响应新版诊断脚本。可只刷新该原帖再测；刷新会关闭已有弹窗。';
    const ping = await bounded(browser.tabs.sendMessage(tab.id, { type: 'batch.ping' }, target).catch(() => null), 5000, oldScript);
    if (!ping?.instanceId || ping.probeVersion !== 1) throw new Error(oldScript);
    if (ping.url !== page.url || !same(await browser.tabs.get(tab.id))) throw new Error('原帖在检测前移动或换页，已停止');
    const observeOnly = !!page.purchase?.submittedAt || ['preparing', 'submitted', 'unknown', 'done'].includes(page.purchase?.state);
    const reply = await bounded(browser.tabs.sendMessage(tab.id, { type: 'page.probeDialog', url: page.url, instanceId: ping.instanceId,
      observeOnly, openBefore: Date.now() + 8000 }, target).catch(() => null), 55000, '原帖未在时限内回报检测结果；不会重新打开入口或确认购买');
    if (!reply?.ok) throw new Error(reply?.message || '原帖未返回诊断结果，可能已关闭或刷新；不会重发');
    if (reply.instanceId !== ping.instanceId || reply.url !== page.url || !same(await browser.tabs.get(tab.id))) throw new Error('检测期间原帖或文档发生变化，结果已忽略');
    if (typeof reply.report?.ready !== 'boolean' || typeof reply.report?.text !== 'string') throw new Error('原帖返回的诊断结果不完整');
    return { ...reply.report, text: (needsWake ? '原标签已自动唤醒；' : '') + reply.report.text };
  }
}
