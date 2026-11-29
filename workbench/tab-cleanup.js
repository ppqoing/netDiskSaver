import { isPageUrl } from '../edge-tab-guard/matching.js';

// 限定本次操作的普通窗口和隐私模式，绝不退回到“所有窗口”。
async function checkWindow(browser, windowId, incognito) {
  if (!Number.isInteger(windowId) || windowId < 0) throw Error('请先选择要处理的窗口');
  const win = await browser.windows.get(windowId);
  if (!win || win.id !== windowId || win.type !== 'normal' || !!win.incognito !== incognito) throw Error('窗口已变化或隐私模式不同，请重新选择');
}

// 休眠页直接读取保留的网址，不激活；正在换地址或没有稳定网址的页面不碰。
function eligible(tab, windowId, { incognito, isTemporary }) {
  return !!tab && tab.windowId === windowId && !!tab.incognito === incognito && isPageUrl(tab.url)
    && (!tab.pendingUrl || tab.pendingUrl === tab.url) && !isTemporary(tab.id);
}

// 一次枚举按完整网址分组；优先保留活动页、固定页，再取窗口中靠左的页。
export async function scanDuplicateTabs(browser, windowId, context) {
  await checkWindow(browser, windowId, context.incognito);
  const byUrl = new Map();
  for (const tab of await browser.tabs.query({ windowId })) {
    if (!eligible(tab, windowId, context)) continue;
    if (!byUrl.has(tab.url)) byUrl.set(tab.url, []);
    byUrl.get(tab.url).push(tab);
  }
  const groups = []; // 只向管理界面返回重复组，不传递无关的浏览记录。
  for (const [url, matches] of byUrl) {
    if (matches.length < 2) continue;
    matches.sort((a, b) => a.index - b.index);
    const keeper = matches.find(t => t.active) || matches.find(t => t.pinned) || matches[0];
    groups.push({ url, keeperId: keeper.id, tabs: matches.map(t => ({ id: t.id, index: t.index, title: t.title || url,
      active: !!t.active, pinned: !!t.pinned, discarded: !!t.discarded, canClose: t.id !== keeper.id && !t.active && !t.pinned })) });
  }
  return groups;
}

// 只操作预览中明确选中的编号；每次关闭前重新核对保留页和副本，不改选其他候选。
export async function closeDuplicateTabs(browser, windowId, picks, context) {
  await checkWindow(browser, windowId, context.incognito);
  if (!Array.isArray(picks)) throw Error('请先扫描并勾选副本');
  const keepers = new Set(picks.map(p => p?.keeperId)), seen = new Set();
  let closed = 0, skipped = 0;
  for (const pick of picks) {
    if (!Number.isInteger(pick?.id) || seen.has(pick.id)) continue;
    seen.add(pick.id);
    if (!isPageUrl(pick.url) || !Number.isInteger(pick.keeperId) || keepers.has(pick.id)) { skipped++; continue; }
    try {
      const [copy, keeper] = await Promise.all([browser.tabs.get(pick.id), browser.tabs.get(pick.keeperId)]);
      if (![copy, keeper].every(t => eligible(t, windowId, context) && t.url === pick.url) || copy.active || copy.pinned) { skipped++; continue; }
      await browser.tabs.remove(copy.id); closed++;
    } catch { skipped++; } // 用户已关、已移动，或浏览器拒绝关闭时继续其余项。
  }
  return { closed, skipped };
}
