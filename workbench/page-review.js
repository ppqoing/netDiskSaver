import { createAutosave } from '../batch/autosave.js';
import { createGroupView } from '../batch/group-view.js';
import { labels, sizeText } from '../batch/display.js';

// 编辑器运行在扩展页面，链接和密码不会插入原网站的 DOM。当前视图只绑定一个批次。
const batchId = new URLSearchParams(location.search).get('batchId');
const root = document.querySelector('#group'), context = document.querySelector('#context'), notice = document.querySelector('#notice');
const drafts = new Map(), actions = { 'batch.groupEdit':'groupEdit', 'batch.edit':'edit', 'batch.resourceAdd':'add', 'batch.resourceRemove':'remove' };
const busy = value => ['running','waiting','pausing','stopping'].includes(value?.status);
const message = text => { notice.textContent = text; }, onError = error => message(error.message);
let current = null, timer, deleted = false; // 合并可见页刷新；删除终态阻止迟到响应恢复旧结果。

// 首次读取便固定原网址；后续消息即使同标签换页也不得带走旧结果。
async function sendCommand(command) {
  const get = command.type === 'batch.get', action = actions[command.type];
  if (!get && !action) throw new Error('此处只允许校准当前网页');
  const result = await chrome.runtime.sendMessage({type:get ? 'pageReview.get' : 'pageReview.change', batchId,
    source:current?.groups[0].url, action, groupId:current?.groups[0].id,
    resourceId:command.resourceId, version:command.version, patch:command.patch});
  if (!result?.ok) throw new Error(result?.message || '无法读取本页扫描结果');
  if (!result.batch) { render(null, true); throw new Error('此页记录已删除或不再匹配，请返回工作台核对。'); }
  return result;
}
const autosave = createAutosave({ drafts, getBatch:() => current, sendCommand,
  onSaved:value => { render(value); message('校准已同步到批次'); },
  onState:key => view.updateState(key), onError });
const view = createGroupView({ pageReview:true, drafts, autosave, root, sendCommand, message, onError, refresh,
  beforeAction:autosave.flush, rerender:() => render(current, true), sizeText, labels });

// 展示已存快照及状态；在途、已保存及共享项的限制和工作台保持一致。
function render(value, force = false) {
  if (deleted && value) return;
  if (!value) {
    current = null; autosave.reset(); root.replaceChildren(); context.textContent = '没有此网页的扫描结果。'; return;
  }
  if (current && value.revision < current.revision) return;
  const locked = busy(value), rebuild = force || !current || busy(current) !== locked;
  current = value;
  if (document.hidden) return; // 自动保存仍更新基线，但隐藏期间不重建界面；前台统一强制刷新。
  context.textContent = ['批次：' + new Date(value.createdAt).toLocaleString(), value.page.error || labels[value.page.status],
    locked ? '批次正在处理，暂时只读' : '修改会自动保存到此批次，不会转存或购买'].filter(Boolean).join(' · ');
  const typing = root.contains(document.activeElement) && document.activeElement.matches('input,select');
  if (!rebuild && (typing || drafts.size)) { view.updatePaths(value); view.updatePurchases(value); view.updateProgress(value, root.querySelector('.resource-group')); return; }
  root.replaceChildren(view.renderGroup(value, value.groups[0], value.resources, locked));
}

// 工作台修改或删批次后重取这一页；编辑器不订阅或读取其他批次的内容。
async function refresh(force = false) {
  if (document.hidden || deleted) return; // 隐藏页不响应高频进度读库，失焦保存独立走 sendCommand。
  const {batch} = await sendCommand({type:'batch.get'});
  if (!document.hidden && !deleted) render(batch, force); // 请求在途时切换或删除，也不得绘制旧结果。
}
chrome.runtime.onMessage.addListener(event => {
  if (event.batchId !== batchId) return;
  if (event.type === 'batch.deleted') { deleted = true; clearTimeout(timer); render(null, true); message('此批次已删除'); }
  if (event.type === 'batch.updated' && !document.hidden && !deleted) { clearTimeout(timer); timer = setTimeout(() => refresh().catch(onError), 120); }
});
document.addEventListener('visibilitychange', () => {
  clearTimeout(timer); // 取消隐藏前排队的进度刷新，回前台只取最新快照一次。
  if (document.hidden) autosave.flush().catch(onError);
  else refresh(true).catch(onError);
});
// iframe 内的按键不会冒泡到原网页，仅通知父面板收起，不传任何结果或权限。
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && parent !== window) { event.preventDefault(); parent.postMessage('netdisk-saver:collapse-review', '*'); }
});
refresh(true).catch(onError);
