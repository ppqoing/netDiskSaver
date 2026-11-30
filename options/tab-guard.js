const reminder = document.querySelector('#tab-guard-enabled'), silent = document.querySelector('#tab-guard-silent');
const status = document.querySelector('#tab-guard-status');
let confirmed, busy = false; // 只使用后台已确认的值；写入期间锁定两个开关，失败时恢复显示。

// 长期提醒与会话静默分别提交，关闭总开关会同时撤销本次静默授权。
async function sync(type = 'getSettings', enabled) {
  if (busy) return;
  busy = true; reminder.disabled = silent.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'tabGuard.' + type, enabled });
    if (!result?.ok) throw Error(result?.error || result?.message || '请从综合工作台打开设置');
    confirmed = result;
    status.textContent = !result.available ? '当前浏览器缺少会话存储，请更新后再启用。'
      : !result.enabled ? '提醒已关闭。' : result.silent ? '静默关闭已开启，仅本次浏览器有效。' : '提醒已开启；静默关闭未开启。';
  } catch (error) { status.textContent = error.message; }
  finally {
    reminder.checked = !!confirmed?.enabled; silent.checked = !!confirmed?.silent;
    reminder.disabled = !confirmed?.available; silent.disabled = reminder.disabled || !reminder.checked;
    busy = false;
  }
}
reminder.addEventListener('change', () => sync('setEnabled', reminder.checked));
silent.addEventListener('change', () => sync('setSilent', silent.checked));
// 其他工作台窗口改了偏好时刷新，不监听频繁变化的标签快照。
chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === 'local' && 'workbench.tabGuard.enabled' in changes) ||
      (area === 'session' && 'workbench.tabGuard.silentSession' in changes)) sync();
});
sync();
