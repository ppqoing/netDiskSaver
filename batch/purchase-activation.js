// 购买期间只借用目标窗口的活动页，不提升窗口焦点；异步浏览器调用有独立期限。
async function bounded(action, deadline) {
  if (Date.now() >= deadline) throw new Error('购买标签激活超时');
  let timer;
  try {
    return await Promise.race([action(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('购买标签激活超时')), Math.max(1, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); }
}

// 返回归还租约：若用户已自行切换或原标签已离开窗口，就不擅自切回。
export async function borrowPurchaseActivation(browser, expected, deadline = Date.now() + 5000) {
  const current = await bounded(() => browser.tabs.get(expected.id), deadline);
  if (current.id !== expected.id || current.windowId !== expected.windowId || current.url !== expected.url || current.pendingUrl) {
    throw new Error('购买前标签身份已改变，未激活');
  }
  const [previous] = await bounded(() => browser.tabs.query({ windowId: expected.windowId, active: true }), deadline);
  if (!previous || previous.id === current.id) return { release: async () => {} };
  let switched = false, userChanged = false, released = false; // 分清本次自动切换和后续人工选择。
  const activated = info => {
    if (info.windowId === expected.windowId && info.tabId !== expected.id) userChanged = true;
  };
  browser.tabs.onActivated.addListener(activated);
  async function release() {
    if (released) return;
    released = true;
    const cleanupDeadline = Date.now() + 1000;
    try {
      if (!switched || userChanged) return;
      const [active] = await bounded(() => browser.tabs.query({ windowId: expected.windowId, active: true }), cleanupDeadline);
      const original = await bounded(() => browser.tabs.get(previous.id), cleanupDeadline);
      if (!userChanged && active?.id === expected.id && original.id === previous.id && original.windowId === expected.windowId) {
        await bounded(() => browser.tabs.update(previous.id, { active: true }), cleanupDeadline);
      }
    } catch { /* 用户关页或关窗不改变已知购买结果。 */ }
    finally { browser.tabs.onActivated.removeListener(activated); }
  }
  try {
    switched = true; // 即使调用无回执，也尝试归还已经发生的切换。
    await bounded(() => browser.tabs.update(expected.id, { active: true }), deadline);
    return { release };
  } catch (error) { await release(); throw error; }
}
