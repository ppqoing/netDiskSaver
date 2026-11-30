import { createRecordFiles, FILES_CHANGED_KEY } from '../workbench/record-files.js';

const files = createRecordFiles(); // 设置和批次读写同一扩展源文件配置。
const shown = new Map(); // 保存各行实际展示的句柄，授权不会悄悄指向其他窗口的新选择。
const labels = { unselected: '未选择文件', prompt: '待授权读写', granted: '已授权读写', denied: '已拒绝读写授权，可点击重新申请', unsupported: '浏览器不支持文件读写授权', unavailable: '句柄已失效，请重新选择文件' };
let revision = 0; // 忽略过期异步查询，防止刷新回填旧名称。

// 只查询权限和文件名，不读取文件内容，不主动触发权限弹窗。
async function refresh() {
  const current = ++revision;
  try {
    const states = await Promise.all(['mapping', 'other'].map(kind => files.getState(kind)));
    if (current !== revision) return;
    for (const state of states) {
      shown.set(state.kind, state);
      document.getElementById('authorize-'+state.kind+'-file').textContent = state.permission === 'granted' ? '已授权，无需重复申请' : '申请读写权限';
      document.getElementById(`${state.kind}-file-state`).textContent = `${state.name || '未选择'} · ${labels[state.permission] || '权限未知，请重新选择'}`;
      document.getElementById(`authorize-${state.kind}-file`).disabled = !state.handle || ['granted','unsupported', 'unavailable'].includes(state.permission);
    }
  } catch (error) {
    for (const kind of ['mapping', 'other']) document.getElementById(`${kind}-file-message`).textContent = `读取配置失败：${error.message}`;
  }
}

// 操作函数在点击处理器内同步调用；结束后只刷新状态，不触发自动写入。
for (const kind of ['mapping', 'other']) {
  const output = document.getElementById(`${kind}-file-message`); // 每个文件独立显示错误和取消结果。
  for (const operation of ['select', 'authorize']) {
    const button = document.getElementById(`${operation}-${kind}-file`);
    button.addEventListener('click', async () => {
      output.textContent = ''; button.disabled = true;
      try {
        if (operation === 'select') {
          await files.selectFile(kind);
          output.textContent = '已保存选择；如显示待授权，请点击“申请读写权限”。';
        } else {
          const result = await files.requestPermission(kind, shown.get(kind)?.handle);
          output.textContent = result.permission === 'granted' ? '已取得读写权限。' : '未取得读写权限；已保留当前文件，可再次申请。';
        }
      } catch (error) {
        output.textContent = error.name === 'AbortError' ? '已取消选择，保留原文件。' : `操作失败：${error.message}`;
      } finally { button.disabled = false; await refresh(); }
    });
  }
}

chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes[FILES_CHANGED_KEY]) refresh(); });
window.addEventListener('focus', refresh); // 重新进入设置时读取外部入口的选择和权限变更。
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
refresh();
