import { createBatchStore } from './store.js';
import { groupSlices, cardSignature, rowSignature, pageScanKey, pageScanStatus } from './group-list.js';
import { createGroupView, groupPurchaseResults, rescanHint } from './group-view.js';
import { createFileWriter, recordLine } from './file-writer.js';
import { localFilesSummary } from './local-files.js';
import { chooseManualLinks } from './manual-save-dialog.js';
import { groupResources } from './resource-groups.js';
import { createAutosave } from './autosave.js';
import { summarize } from './model.js';
import { labels, sizeText, progressStage, progressRun, stageProgress, progressText, verificationCounts } from './display.js';
import { appendLog, formatLogs } from './activity-log.js';
import { mountWorkbench } from '../workbench/shell.js';

const elements = Object.fromEntries([...document.querySelectorAll('[id]')].map((element) => [element.id, element])); // 移入浮窗后仍引用真实控件。
const query = new URLSearchParams(location.search);
const showArea = mountWorkbench(elements); // 切换分区不卸载原批次或文件句柄。
const RECENT_KEY = 'workbench.recentBatch'; // 只记最近打开的批次 ID，不复制资源或敏感数据。
const drafts = new Map(); // 每条未提交草稿包含编辑起始版本，后台进度不能覆盖用户输入。
const groupCards = new Map(); // 当前筛选中仍挂载的组；只保存 DOM 节点和显示签名，不保存历史批次。
const pageScanStates = new Map(); // 批次/页面 -> 本次即时重扫状态，旧批次回包不能污染当前工作台。
let localLogs = []; // 后台不可达时也保留当前窗口内的错误，恢复写入后去重。
let batchId = query.get('batchId') || '', current = null, floating = null, refreshing = null, refreshTimer;
const localRuns = new Set(); // 当前宿主发起的本地处理；进度和完成提示始终绑定点击时的批次。
const choosingSave = new Set(); // 同一窗口的连续点击共用一次确认；不同组仍各自可用。
const purchaseLabels = { preparing: '打开购买确认', submitted: '已提交，等待结果', done: '已解锁并提取', failed: '购买未完成', unknown: '购买结果待核对', duplicate: '跳过重复帖子' };
const message = (text) => { elements.message.textContent = text; };
const node = (tag, text, className) => { const value = document.createElement(tag); if (text != null) value.textContent = text; if (className) value.className = className; return value; };
async function sendCommand(command) {
  const request = { batchId, ...command }; // 请求绑定发出时的批次，异步切换不会串写。
  try {
    const result = await chrome.runtime.sendMessage(request);
    if (!result?.ok) throw new Error(result?.message || '后台未响应，请重开控制台');
    return result;
  } catch (error) { await reportError(error, command.type === 'batch.probeDialog' ? '弹窗检测' : /Edit|edit|settings/.test(command.type) ? '自动保存' : command.type, request); throw error; }
}
// 本地操作失败先可见，再尝试持久化；日志上报失败不递归、不影响原错误提示。
async function reportError(error, stage = '自动保存', command = {}) {
  message(error.message); if (error.logged) return; error.logged = true;
  const originId = command.batchId ?? batchId;
  const context = { ...current, logs: [], resources: [...(current?.resources || []), ...[...drafts.values()].map((draft) => draft.patch)] };
  const entry = appendLog(context, { level: 'error', stage, message: error.message, pageId: command.pageId, resourceId: command.resourceId }).logs[0];
  localLogs.push({ ...entry, batchId: originId }); localLogs = localLogs.slice(-200); renderLogs();
  if (!originId) return;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'batch.log', batchId: originId, ...entry });
    if (result?.ok) {
      localLogs = localLogs.filter((value) => value.id !== entry.id);
      if (originId === batchId) renderBatch(result.batch, summarize(result.batch));
    }
  } catch { /* 后台失败保留窗口内的日志，不无限重试。 */ }
}
function renderLogs() {
  const level = elements['log-level'].value;
  const entries = [...(current?.logs || []), ...localLogs.filter((entry) => entry.batchId === batchId)].filter((entry) => level === 'all' || entry.level === level);
  const output = elements['activity-log'], atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 30;
  const text = formatLogs(entries, current).join('\n') || '暂无日志；扫描、校验、保存及操作失败会显示在这里。';
  if (output.textContent !== text) { output.textContent = text; if (atBottom) output.scrollTop = output.scrollHeight; }
  elements['log-count'].textContent = `${entries.length} 条 · 每批次最多保留最近 1000 条`;
}
const writer = createFileWriter({ sendCommand, handleStore: createBatchStore() }); // 此数据库实例只读写句柄，不直接改任务状态。
const autosave = createAutosave({ drafts, getBatch: () => current, sendCommand,
  onSaved: (batch) => { renderBatch(batch, summarize(batch)); message('修改已自动保存'); },
  onState: (key) => groupView.updateState(key), onError: reportError,
});
const groupView = createGroupView({ drafts, autosave, root: elements.console, beforeAction: flushEdits, sendCommand,
  saveGroup: async (groupId,id,doc) => {
    const key=id+':'+groupId;
    if (batchId !== id || choosingSave.has(key)) return;
    choosingSave.add(key);
    try {
      await flushEdits(groupId);
      if (batchId !== id) return;
      const plan=await sendCommand({type:'batch.groupSaveChoices',batchId:id,groupId}), choices=plan.choices.filter(c=>!c.active);
      if (!choices.length) return plan.choices.length ? '这些链接已经排队或正在保存，不会重复提交。' : '本组暂无可转存的分享。可新增百度、夸克、迅雷或 PikPak 链接；磁力和其他链接仅支持本地记录。';
      const selected=await chooseManualLinks(doc,choices);
      if (!selected || batchId !== id) return;
      const result=await sendCommand({type:'batch.manualGroupSave',batchId:id,groupId,requestId:crypto.randomUUID(),selected,confirmed:choices.some(c=>c.confirm)});
      if (batchId === id) { message(result.message); await refresh(); }
    } finally { choosingSave.delete(key); }
  },
  getSelectedWindowId: () => elements['window-select'].value === '' ? undefined : Number(elements['window-select'].value), // 未选择时只查原窗口。
  retryFiles: async (resourceId) => { await writer.retry(batchId, resourceId); await refresh(true); },
  scanPageNow: rescanPageNow, getPageScanState: (pageId, id) => pageScanStates.get(pageScanKey(id, pageId)),
  getGroupCard: groupId => groupCards.get(groupId)?.card,
  message, onError: reportError, refresh, rerender: renderRows, sizeText, labels }); // 网页分组与链接编辑独立封装。
function action(id, callback) {
  elements[id].addEventListener('click', async () => { try { await callback(); } catch (error) { await reportError(error, error.draftKey ? '自动保存' : id); } });
}
function button(text, callback, className) {
  const element = node('button', text, className);
  element.type = 'button'; element.addEventListener('click', async () => { try { await callback(); } catch (error) { message(error.message); } }); return element;
}
// 大字节整数直接计算，避免超出 JavaScript 安全整数后显示错误。
function settings() {
  return { rootPath: elements['root-path'].value, concurrency: Number(elements.concurrency.value), pikpakLocal: elements['pikpak-local'].checked, xunleiLocal: elements['xunlei-local'].checked,
    restoreDiscarded: elements['restore-discarded'].checked, delaySeconds: Number(elements['delay-seconds'].value) };
}
async function windows() {
  const selected = elements['window-select'].value || query.get('windowId');
  const result = await sendCommand({ type: 'batch.windows' });
  elements['window-select'].replaceChildren();
  for (const value of result.windows) {
    const option = node('option', `窗口 ${value.id} · ${value.count} 页 · ${value.title}`); option.value = value.id; elements['window-select'].append(option);
  }
  if ([...elements['window-select'].options].some((option) => option.value === selected)) elements['window-select'].value = selected;
  elements['create-batch'].disabled = !result.windows.length;
}
async function history() {
  const selected = elements.history.value; // 刷新列表仍保留用户选择，删除不能串到当前批次。
  const { batches } = await sendCommand({ type: 'batch.list' });
  const placeholder = node('option', '选择历史批次'); placeholder.value = ''; elements.history.replaceChildren(placeholder);
  for (const value of batches.reverse()) {
    const option = node('option', `${new Date(value.createdAt).toLocaleString()} · ${labels[value.status] || value.status}`); option.value = value.id; elements.history.append(option);
  }
  if (batches.some((value) => value.id === selected)) elements.history.value = selected;
  elements['delete-history'].disabled = !elements.history.value;
}
function attachBatch(id) {
  autosave.reset(); batchId = id; setAddressBatch(id);
  chrome.storage.local.set({ [RECENT_KEY]: id }).catch(error => message(error.message));
}
// 只修改批次参数，保留当前工作区与来源窗口，避免切换视图被历史快照撤销。
function setAddressBatch(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set('batchId', id); else url.searchParams.delete('batchId');
  window.history.replaceState(null, '', url);
}
// 所有网页组在同一页中展示；筛选只改变可见内容，不拆组或隐藏到下一页。
function renderRows(force = false) {
  if (!current) return;
  const filter = elements.filter.value, platform = elements['platform-filter'].value;
  const issue = row => ['missing_code','incorrect_code','unavailable','unconfirmed','login_required','failed','conflict'].includes(row.validation?.status);
  const matches = (row) => (platform === 'all' || row.platform === platform) && ( filter === 'all' || row.mode === filter || row.status === filter ||
    (filter === 'missing_code' && row.validation?.status === 'missing_code') || (filter === 'failed' && ['unavailable','failed'].includes(row.validation?.status)) ||
    (filter === 'attention' && (issue(row) || ['needs_attention', 'pending_confirmation'].includes(row.status) ||
      ['unconfirmed','partial','not_found','unsupported','failed'].includes(row.saveVerification?.status))) ||
    (filter === 'pending' && ['pending_validation', 'validating', 'ready', 'saving'].includes(row.status)));
  const list = elements.resources, visible = [], activeGroups = [], confirmingGroups = []; // 即使筛选隐藏了正在处理的组，顶部也显示它的原序号。
  list.classList.toggle('large-group-list', current.groups.length >= 200);
  for (const slice of groupSlices(current)) {
    if (slice.view.groupProgress.active) activeGroups.push(slice.view.groupNumber);
    if (slice.view.groupProgress.confirming) confirmingGroups.push(slice.view.groupNumber);
    const rows = slice.rows.filter(matches);
    if (rows.length || platform === 'all' && (filter === 'all' || ['attention', 'failed'].includes(filter) && groupPurchaseResults(slice.view, slice.group).some(r => r.warning))) visible.push({slice, rows});
  }
  renderCurrentProgress(current, activeGroups, confirmingGroups);
  elements.pagination.textContent = `${current.resources.filter(matches).length} 条（去重） · ${visible.length} 个网页组 · 全部同页显示`;
  const busy = !!current.fileLease?.bulkLocal || ['running', 'waiting', 'pausing', 'stopping'].includes(current.status);
  const ids = new Set(visible.map(item => item.slice.group.id));
  for (const [id, entry] of groupCards) if (!ids.has(id)) { entry.card.remove(); groupCards.delete(id); }
  if (!visible.length) {
    if (!list.firstElementChild) list.append(node('p', '尚无匹配网页组。可先扫描或更改筛选条件。', 'muted'));
    return;
  }
  if (!groupCards.size) list.replaceChildren(); // 移除空列表提示，已有组卡不动。
  const active = list.ownerDocument.activeElement;
  let cursor = list.firstElementChild;
  for (const {slice, rows} of visible) {
    const {group, view} = slice, signature = cardSignature(slice, rows, busy, drafts.has('add:' + group.id));
    let entry = groupCards.get(group.id);
    if (!entry) {
      const card = groupView.renderGroup(view, group, rows, busy, false);
      entry = { card, signature, rows: new Map() }; groupCards.set(group.id, entry);
    }
    entry.partial = false;
    if (force === true || entry.signature !== signature) {
      const editingHeader = active?.matches('input,select,textarea') && entry.card.contains(active) && !active.closest('.resource-card');
      if (force !== true && editingHeader) {
        groupView.updatePaths(view, entry.card, rows); groupView.updatePurchases(view, entry.card); entry.partial = true;
      } else {
        groupView.updateGroup(entry.card, view, group, rows, busy); entry.signature = signature;
      }
    }
    const progressKey = view.groupNumber + ':' + JSON.stringify(view.groupProgress);
    if (entry.progressKey !== progressKey) { groupView.updateProgress(view, entry.card); entry.progressKey = progressKey; }
    const links = entry.card.querySelector('.group-links'), rowIds = new Set(rows.map(row => row.id));
    for (const [id, item] of entry.rows) if (!rowIds.has(id)) { item.card.remove(); entry.rows.delete(id); }
    if (rows.length && !entry.rows.size) links.replaceChildren();
    let rowCursor = links.firstElementChild;
    for (const row of rows) {
      const signature = rowSignature(row, view, busy); // 只替换真正变化的行，不复制同组其他数百条控件。
      let item = entry.rows.get(row.id);
      if (!item || force === true || item.signature !== signature) {
        if (force !== true && item?.card.contains(active)) {
          groupView.updateResource(item.card, view, group, row, busy); entry.partial = true;
        }
        else {
          const card = groupView.renderResource(view, group, row, busy);
          if (item) { if (rowCursor === item.card) rowCursor = card; item.card.replaceWith(card); }
          item = { card, signature }; entry.rows.set(row.id, item);
        }
      }
      if (item.card !== rowCursor) links.insertBefore(item.card, rowCursor);
      rowCursor = item.card.nextElementSibling;
    }
    if (!rows.length && !links.firstElementChild) links.append(node('p', '此网页暂无线索，可点击“新增链接”手动补充。', 'muted'));
    if (entry.card !== cursor) list.insertBefore(entry.card, cursor);
    cursor = entry.card.nextElementSibling;
  }
}
// 进度按本轮任务全量计算，不受列表筛选影响；失败也是已处理，待确认不是已完成。
function renderCurrentProgress(batch, activeGroups, confirmingGroups) {
  const stage = progressStage(batch), value = stageProgress(stage, batch.pages, batch.resources, progressRun(batch, stage));
  const bar = elements['progress-bar'], percent = value.total ? Math.floor(value.processed * 100 / value.total) : 0;
  elements['batch-progress'].hidden = false; bar.max = value.total || 1; bar.value = value.processed;
  elements['progress-count'].textContent = '当前进度：' + progressText(value) + (value.total ? '（' + percent + '%）' : '（无适用项目）');
  // 限制提示长度，数百组一起等待时不会把管理页往下推。
  const groupList = numbers => numbers.slice(0, 5).map(number => '组 ' + number).join('、') + (numbers.length > 5 ? ' 等 ' + numbers.length + ' 组' : '');
  const activity = activeGroups.length ? '正在处理：' + groupList(activeGroups) : labels[batch.status];
  elements['progress-activity'].textContent = [activity, value.confirming && '待云端确认 ' + value.confirming + ' 条：' + groupList(confirmingGroups),
    value.attention && '需处理 ' + value.attention + (['scan','purchase'].includes(stage) ? ' 页' : ' 条')].filter(Boolean).join(' · ');
}
function renderBatch(batch, summary, force = false) {
  if (current?.id === batch.id && current.revision > batch.revision) return; // 旧刷新不能覆盖刚刚确认的自动保存。
  // 保存中的规则保留当前输入；已确认的数据和切换批次才同步到控件。
  if (current?.id !== batch.id || !drafts.has('settings')) {
    elements['pikpak-local'].checked = batch.settings.pikpakLocal; elements.concurrency.value = batch.settings.concurrency;
    elements['xunlei-local'].checked = batch.settings.xunleiLocal !== false;
    elements['root-path'].value = batch.settings.rootPath; elements['restore-discarded'].checked = batch.settings.restoreDiscarded;
    elements['delay-seconds'].value = batch.settings.delaySeconds ?? 5;
  }
  current = batch;
  renderLogs();
  const purchaseScope = batch.purchaseWindowId != null && batch.purchaseWindowId !== batch.sourceWindowId ? ` · 本轮购买窗口 ${batch.purchaseWindowId}` : '';
  elements.scope.textContent = `固定窗口 ${batch.sourceWindowId}${purchaseScope} · 快照 ${batch.pages.length} 页 · ${labels[batch.status]} · 新打开的标签需手动追加`;
  elements.summary.replaceChildren();
  for (const [name, value] of [['已扫描 / 跳过', `${summary.pages.done}/${summary.pages.total}`], ['资源 / 成功', `${summary.resources.total} / ${summary.resources.succeeded}`],
    ['失败 / 需操作', `${summary.resources.failed} / ${summary.resources.needsAction + summary.pages.needsAction}`], ['已知总大小', sizeText(summary.size.all)],
    ['所选待保存', sizeText(summary.size.selected)], ['云端已完成', sizeText(summary.size.cloudSaved)], ['本地已记录', sizeText(summary.size.localSaved)]]) {
    const item = node('div', name, 'metric'); item.append(node('strong', value)); elements.summary.append(item);
  }
  const checks = batch.resources.filter((row) => row.validation); // 显示最近一次逐条校验结果，不与转存成功计数混用。
  if (checks.length) {
    const metric = node('div', '链接校验', 'metric');
    metric.append(node('strong', `${checks.filter((row) => row.validation.status === 'valid').length} 可用 / ${checks.filter((row) => ['failed','conflict','missing_code','incorrect_code','unavailable','unconfirmed','login_required'].includes(row.validation.status)).length} 未通过`));
    metric.append(node('span', `${checks.filter((row) => row.validation.status === 'unsupported').length} 条不支持在线校验`, 'muted')); elements.summary.append(metric);
  }
  if (batch.verificationRun) {
    const counts = verificationCounts(batch.resources, batch.verificationRun), metric = node('div', '网盘保存核验', 'metric');
    metric.append(node('strong', '目录内已找到 ' + counts.confirmed + ' 条'),
      node('span', '部分 ' + counts.partial + ' · 无法核对 ' + counts.unknown + ' · 未找到 ' + counts.notFound, 'muted'));
    elements.summary.append(metric);
  }
  for (const id of ['scan', 'purchase', 'validate', 'start', 'pause', 'resume', 'stop', 'retry', 'append-tabs', 'rebind', 'export-json', 'export-text', 'delete-batch']) elements[id].disabled = false;
  const busy = ['running', 'waiting', 'pausing', 'stopping'].includes(batch.status);
  const localButton = elements['process-local'], result = elements['local-files-result'];
  localButton.disabled = busy || localRuns.has(batch.id) || !batch.resources.length && !batch.fileLease?.bulkLocal;
  localButton.title = busy ? '先暂停当前批次并等待在途任务结束' : '核对当前设置的两个文件，只追加缺失记录，不触发云端转存';
  result.hidden = !localRuns.has(batch.id) && !batch.lastLocalFiles;
  result.textContent = localRuns.has(batch.id) ? '正在核对并追加本地文件…' : batch.lastLocalFiles ? localFilesSummary(batch.lastLocalFiles) : '';
  // 旧批次困在确认退避时也允许转为只读核验；有在途写入时仍由后台拒绝切换。
  const hasCloud = batch.resources.some(row => row.mode === 'cloud'), verify = elements['verify-saved'];
  verify.disabled = !hasCloud || (busy && !(batch.mode === 'auto' && batch.status === 'waiting'));
  verify.title = !hasCloud ? '此批次没有选为“保存到网盘”的链接' : verify.disabled ? '请先暂停当前任务，等在途操作结束后再核验' : '核对目标目录中的实际文件，不重新保存';
  for (const id of ['scan', 'purchase', 'validate', 'start', 'append-tabs', 'rebind', 'delete-batch', 'resume', 'retry', 'root-path', 'concurrency', 'delay-seconds', 'pikpak-local', 'xunlei-local', 'restore-discarded']) elements[id].disabled = busy;
  elements.pause.disabled = !busy; elements.stop.disabled = !busy;
  renderRows(force);
  elements.pages.replaceChildren();
  renderPageProgress(batch);
}

// 已完成状态带有 attempts 快照；整批新扫描开始后旧结果不得继续遮挡页面状态。
function pageScanStateFor(batch, page) {
  const state = pageScanStates.get(pageScanKey(batch.id, page.id));
  return state && (state.promise || state.kind === 'scanning' || state.attempts == null || state.attempts === page.attempts) ? state : null;
}

// 底部只展示少量页面进度；按钮与网页组顶部共用指定页立即重扫调用。
function renderPageProgress(batch) {
  elements.pages.replaceChildren();
  const pending = batch.pages.filter(page => !['done', 'skipped'].includes(page.status) || page.purchase);
  const busy = ['running', 'waiting', 'pausing', 'stopping'].includes(batch.status);
  for (const page of pending.slice(0, 50)) {
    const immediate = pageScanStateFor(batch, page);
    const pageText = immediate?.text || `${page.status === 'purchasing' ? '购买中' : labels[page.status]}${page.error ? ' · ' + page.error : ''}`;
    const line = node('div', null, 'page-row'); line.append(node('span', `${pageText} · ${page.title || page.url} ${page.purchase ? ' · ' + purchaseLabels[page.purchase.state] : ''}`));
    line.append(button('原帖 / 面板', () => sendCommand({ type: 'batch.jump', pageId: page.id, target: 'panel' })));
    const rescan = button('重新扫描此页', () => rescanPageNow(page.id, batch.id), 'rescan-page');
    rescan.disabled = !!immediate?.promise; rescan.title = rescanHint(busy); line.append(rescan); elements.pages.append(line);
  }
  if (pending.length > 50) elements.pages.append(node('p', `另有 ${pending.length - 50} 页未完成，完成前面任务后会继续显示；完整状态可导出。`));
  if (!pending.length) elements.pages.append(node('p', '全部页面已扫描或已跳过。'));
}

// 将本次指定页重扫状态写回当前工作台；状态键绑定批次，切换历史批次后只留在旧卡片。
function setPageScanState(targetBatchId, pageId, state) {
  const key = pageScanKey(targetBatchId, pageId);
  pageScanStates.set(key, state);
  if (batchId === targetBatchId && current?.id === targetBatchId) {
    groupView.updateScanState(current, pageId);
    renderPageProgress(current);
  }
}

// 工作台和底部页面进度共用此调用：只读取指定 pageId，不排队或重启整批任务。
async function rescanPageNow(pageId, targetBatchId = batchId) {
  const confirmedBatchId = targetBatchId;
  if (!confirmedBatchId || batchId !== confirmedBatchId || current?.id !== confirmedBatchId) throw new Error('批次已切换，请在当前批次重新选择页面');
  const page = current.pages.find(item => item.id === pageId);
  if (!page) throw new Error('找不到选定的来源页面');
  const key = pageScanKey(confirmedBatchId, pageId), previous = pageScanStates.get(key);
  if (previous?.promise) return previous.promise; // 双击或多个入口同时点击只保留一个请求。
  if (['running', 'waiting', 'pausing', 'stopping'].includes(current.status)) {
    const error = new Error('批次正在处理，请先暂停当前操作');
    setPageScanState(confirmedBatchId, pageId, { kind: 'error', text: '扫描失败：' + error.message, attempts: page.attempts });
    throw error;
  }
  let operation;
  operation = (async () => {
    try {
      const result = await sendCommand({ type: 'batch.scanPageNow', batchId: confirmedBatchId, pageId });
      // 旧批次回包只更新旧键，不允许切换历史后刷新当前页面。
      if (batchId === confirmedBatchId && current?.id === confirmedBatchId && result.batch) {
        renderBatch(result.batch, result.summary || summarize(result.batch));
        const scanned = result.batch.pages.find(item => item.id === pageId);
        const outcome = pageScanStatus(scanned || page);
        const count = result.batch.resources.filter(row => row.sources?.some(source => source.pageId === pageId)).length;
        const text = outcome.kind === 'result' ? `${outcome.text}${count ? `，发现 ${count} 条链接` : '，未发现链接'}` : outcome.text;
        setPageScanState(confirmedBatchId, pageId, { kind: outcome.kind, text, attempts: scanned?.attempts });
        message(text);
      } else {
        const scanned = result.batch?.pages?.find(item => item.id === pageId);
        const outcome = pageScanStatus(scanned || page);
        pageScanStates.set(key, { kind: outcome.kind, text: outcome.text, attempts: scanned?.attempts });
      }
      return result;
    } catch (error) {
      const text = '扫描失败：' + error.message;
      setPageScanState(confirmedBatchId, pageId, { kind: 'error', text, attempts: page.attempts });
      throw error;
    } finally {
      const state = pageScanStates.get(key);
      if (state?.promise === operation) {
        const { promise, ...settled } = state;
        pageScanStates.set(key, settled);
      }
    }
  })();
  pageScanStates.set(key, { kind: 'scanning', text: '正在扫描此页…', attempts: page.attempts, promise: operation });
  if (batchId === confirmedBatchId && current?.id === confirmedBatchId) {
    groupView.updateScanState(current, pageId);
    renderPageProgress(current);
  }
  return operation;
}

async function refresh(force = false) {
  if (!batchId) return;
  if (refreshing) { scheduleRefresh(); return refreshing; }
  refreshing = (async () => {
    const result = await sendCommand({ type: 'batch.get' });
    if (result.batch.id !== batchId) return; // 切换批次前发出的旧刷新不能覆盖新批次设置。
    renderBatch(result.batch, result.summary, force);
    if (elements['auto-file'].checked) writer.drain(batchId).catch((error) => message(error.message));
  })().finally(() => { refreshing = null; }); return refreshing;
}
function scheduleRefresh() {
  if (refreshTimer) return; // 合并连续通知但不重置倒计时，快速扫描期间也能定期看见进度。
  refreshTimer = setTimeout(() => { refreshTimer = null; refresh().catch(error => message(error.message)); }, current?.groups.length >= 200 ? 500 : 150);
}
chrome.runtime.onMessage.addListener((value) => {
  if (value.type === 'batch.updated' && value.batchId === batchId) scheduleRefresh();
  if (value.type === 'batch.deleted') {
    if (value.batchId === batchId) clearCurrentBatch();
    history().catch((error) => message(error.message));
  }
});

// 用户点击直接打开 Document PiP；无能力时继续保留普通控制台。
async function openFloatingWindow() {
  if (!window.documentPictureInPicture) { message('当前浏览器不支持置顶浮窗，请使用普通控制台'); return; }
  if (floating && !floating.closed) { floating.focus(); return; }
  floating = await window.documentPictureInPicture.requestWindow({ width: 980, height: 760 });
  const style = floating.document.createElement('link'); style.rel = 'stylesheet'; style.href = chrome.runtime.getURL('batch/manager.css'); floating.document.head.append(style);
  floating.document.title = '网盘快存 · 置顶控制台'; floating.document.body.append(elements.console); elements['host-note'].hidden = false;
  floating.addEventListener('pagehide', () => { elements['batch-view'].append(elements.console); elements['host-note'].hidden = true; floating = null; }, { once: true });
}
action('open-pip', openFloatingWindow);
action('refresh-windows', windows);
action('create-batch', async () => {
  await flushEdits();
  const result = await sendCommand({ type: 'batch.create', windowId: Number(elements['window-select'].value), settings: settings() });
  attachBatch(result.batch.id); renderBatch(result.batch, result.summary, true); await history(); message('范围已固定。仅扫描可先逐条编辑；自动处理会按当前规则写入网盘。');
});
action('load-history', async () => {
  if (!elements.history.value) return;
  await flushEdits();
  const result = await sendCommand({ type: 'batch.get', batchId: elements.history.value });
  attachBatch(result.batch.id); renderBatch(result.batch, result.summary, true); // 取得设置后再切换当前身份，避免点击应用时串用旧值。
});
for (const [id, command, mode] of [['scan', 'start', 'scan'], ['purchase', 'start', 'purchase'], ['validate', 'start', 'validate'], ['verify-saved', 'start', 'verifySaved'], ['start', 'start', 'auto'], ['pause', 'pause'], ['resume', 'resume'], ['stop', 'stop'], ['retry', 'retryFailed']]) {
  action(id, async () => {
    const confirmedBatch = batchId, windowValue = elements['window-select'].value; // 锁定点击时的范围，防止自动保存期间切换批次。
    if (['start', 'resume', 'retryFailed'].includes(command)) await flushEdits();
    if (batchId !== confirmedBatch) throw new Error('批次已切换，请在当前批次重新操作');
    const buying = mode === 'purchase' || (['resume', 'retryFailed'].includes(command) && current?.mode === 'purchase');
    if (buying && (windowValue === '' || !Number.isSafeInteger(Number(windowValue)) || Number(windowValue) < 0)) throw new Error('请先选择工作区所在的目标窗口');
    if (buying && !window.confirm(`将在窗口 ${windowValue} 中购买本批次完整网址唯一匹配的帖子，自动唤醒休眠页，可能扣除站点积分。购买时临时切换目标窗口的标签，不抢窗口焦点，结束后恢复。旧警告先刷新核对：已解锁只提取，只有确定未获确认授权的过期任务才重试；已有授权的结果不明项不重复购买。完成后只提取，不转存。确定继续？`)) return;
    await sendCommand({ type: 'batch.command', batchId: confirmedBatch, command, mode, confirmPurchase: buying,
      ...(buying ? {selectedWindowId: Number(windowValue)} : {}) }); await refresh();
  });
}
// 新增链接是一次创建动作；开始前提交非空表单，空新增框不能拦住批量任务。
async function flushEdits(onlyGroup) {
  const originId = batchId; // 切换历史记录后不能把先前组的草稿写到新批次。
  // 手动单组保存只等自身及共享拥有者的编辑，不被其他组未填完的草稿阻塞。
  let keys;
  if (onlyGroup && current) {
    const rows=groupResources(current,onlyGroup); keys=new Set(['group:'+onlyGroup,...rows.flatMap(r=>[r.id,'group:'+r.groupId])]);
  }
  await autosave.flush(keys);
  if (batchId !== originId) throw new Error('当前批次已切换，请在对应组重新操作');
  for (const [key, draft] of [...drafts].filter(([key]) => key.startsWith('add:') && (!onlyGroup || key==='add:'+onlyGroup))) {
    if (!Object.values(draft.patch).some((value) => String(value).trim())) { drafts.delete(key); continue; }
    if (!draft.patch.url?.trim()) throw new Error('新增链接尚未填写地址，请填写或取消新增');
    const { batch } = await sendCommand({ type: 'batch.get',batchId:originId }), groupId = key.slice(4);
    const group = batch.groups.find((item) => item.id === groupId); if (!group) throw new Error('新增链接的网页组已删除');
    if (batchId !== originId) throw new Error('当前批次已切换，请在对应组重新操作');
    const result = await sendCommand({ type: 'batch.resourceAdd', batchId:originId,groupId, version: group.version, patch: draft.patch });
    if (batchId !== originId) return;
    drafts.delete(key); renderBatch(result.batch, summarize(result.batch));
  }
}
// 批次规则也自动保存，未建批次时只保留为创建时的初始配置。
for (const [id, key] of Object.entries({ 'root-path': 'rootPath', concurrency: 'concurrency', 'delay-seconds': 'delaySeconds', 'pikpak-local': 'pikpakLocal', 'xunlei-local': 'xunleiLocal', 'restore-discarded': 'restoreDiscarded' })) {
  elements[id].addEventListener('input', () => { if (current) autosave.edit('settings', key, settings()[key]); });
  elements[id].addEventListener('change', () => { if (current) autosave.flush().catch(reportError); });
}
action('append-tabs', async () => { await flushEdits(); await sendCommand({ type: 'batch.appendTabs' }); await refresh(); });
action('rebind', async () => { await flushEdits(); await sendCommand({ type: 'batch.rebind', windowId: Number(elements['window-select'].value) }); await refresh(); });
// 整批文件操作不依赖“自动追加”，不限于当前筛选。退出/切换只影响显示，不跨批次清组。
action('process-local', async () => {
  const id = batchId;
  if (!id || localRuns.has(id)) return;
  localRuns.add(id); elements['process-local'].disabled = true;
  try {
    await flushEdits();
    if (id !== batchId) throw new Error('批次已切换，请在当前批次重新操作');
    const result = elements['local-files-result']; result.hidden = false; result.textContent = '正在核对并追加本地文件…';
    const report = await writer.processLocal(id);
    if (id === batchId) message(localFilesSummary(report));
  } finally { localRuns.delete(id); if (id === batchId) await refresh(); }
});
// 删除后直接清空当前视图而不刷新宿主，避免置顶浮窗随导航关闭。
function clearCurrentBatch() {
  clearTimeout(refreshTimer); refreshTimer = null; groupCards.clear(); autosave.reset(); batchId = ''; current = null; setAddressBatch('');
  elements.summary.replaceChildren(); elements.resources.replaceChildren(); elements.pages.replaceChildren(); elements['batch-progress'].hidden = true;
  elements['process-local'].disabled = true; elements['local-files-result'].hidden = true;
  elements.scope.textContent = '批次已删除。可新建批次或打开其他历史批次。'; elements.pagination.textContent = '0 条';
  renderLogs();
  for (const id of ['scan', 'purchase', 'validate', 'verify-saved', 'start', 'pause', 'resume', 'stop', 'retry', 'append-tabs', 'rebind', 'export-json', 'export-text', 'delete-batch']) elements[id].disabled = true;
}
async function deleteBatch(id) {
  if (!id) throw new Error('请先选择要删除的批次');
  const { batch } = await sendCommand({ type: 'batch.get', batchId: id }); // 将确认绑定到点击时的确切批次。
  if (!window.confirm(`删除 ${new Date(batch.createdAt).toLocaleString()} 的批次（${batch.pages.length} 个标签、${batch.resources.length} 条链接）？\n仅删除本机批次和记录，不删除网盘文件或文本文件。已提交的操作不会撤销，删除后无法恢复本机进度。`)) return;
  if (id === batchId) { elements['auto-file'].checked = false; await writer.stop(); }
  await sendCommand({ type: 'batch.delete', batchId: id, confirmDelete: true });
  if (id === batchId) clearCurrentBatch();
  await history(); message('批次已删除；网盘文件、导出文本和其他批次均保留');
}
action('delete-batch', () => deleteBatch(batchId));
action('delete-history', () => deleteBatch(elements.history.value));
elements.history.addEventListener('change', () => { elements['delete-history'].disabled = !elements.history.value; });
for (const kind of ['mapping', 'other']) for (const create of [false, true]) action((create ? 'new-' : 'pick-') + kind, async () => {
  const name = await writer.selectFile(kind, { create }); elements['file-note'].textContent = `已选择${kind === 'mapping' ? '资源映射' : '第三方链接'}：${name}。保留原格式，只追加，不覆盖已有内容。`; elements['auto-file'].checked = true; if (batchId) await writer.drain(batchId);
});
elements['auto-file'].addEventListener('change', () => { if (elements['auto-file'].checked && batchId) writer.drain(batchId).catch((error) => message(error.message)); });
async function exportResult(format) {
  await flushEdits();
  const { report } = await sendCommand({ type: 'batch.export' });
  const text = format === 'json' ? JSON.stringify(report, null, 2) : report.resources.map(row => recordLine(row)).join('');
  const url = URL.createObjectURL(new Blob([text], { type: format === 'json' ? 'application/json' : 'text/plain;charset=utf-8' }));
  const link = node('a'); link.href = url; link.download = `网盘快存-${batchId.slice(0, 8)}.${format === 'json' ? 'json' : 'txt'}`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
action('export-json', () => exportResult('json')); action('export-text', () => exportResult('text'));
action('copy-logs', async () => { await navigator.clipboard.writeText(elements['activity-log'].textContent); message('已复制当前可见日志，密码与登录凭据已隐藏'); });
elements['log-level'].addEventListener('change', renderLogs);
elements.filter.addEventListener('change', renderRows);
elements['platform-filter'].addEventListener('change',renderRows);
for (const [id, filter] of [['show-attention','attention'],['show-failed','failed']]) action(id, () => { elements.filter.value = filter; renderRows(); });
elements.resources.addEventListener('focusout', event => {
  const card = event.target.closest('.resource-group');
  if (card && groupCards.get(card.dataset.groupId)?.partial) setTimeout(() => { if (current) renderRows(); }, 0);
});
window.addEventListener('beforeunload', (event) => { if ([...drafts].some(([key, value]) => !key.startsWith('add:') || Object.values(value.patch).some(Boolean))) { event.preventDefault(); event.returnValue = ''; } });
window.addEventListener('pagehide', () => { clearTimeout(refreshTimer); autosave.dispose(); writer.stop(); });
elements['pikpak-local'].checked = query.get('pikpakLocal') !== 'false'; // 新批次保守地先记本地，保留用户显式指定的云端偏好。
if (!window.documentPictureInPicture) { elements['open-pip'].disabled = true; elements['pip-note'].textContent = '此浏览器不支持置顶浮窗，使用普通管理窗口；任务与编辑功能不受影响。'; }
try {
  const stored = await chrome.storage.local.get('settings'); elements['root-path'].value = stored.settings?.rootPath || '/网盘快存';
  await windows(); await history();
  const recent = batchId || (await chrome.storage.local.get(RECENT_KEY))[RECENT_KEY]; // 无有效历史时停在空态，不自动建批。
  if (recent && [...elements.history.options].some(option => option.value === recent)) {
    attachBatch(recent); elements.history.value = recent; elements['delete-history'].disabled = false; await refresh(true);
  } else if (batchId) { clearCurrentBatch(); message('此历史批次已不存在，请选择其他批次。'); }
  const own = await chrome.tabs.getCurrent(); // 唯一工作台标签接收显式来源意图，图标激活不发意图。
  async function takeIntent() {
    const { context } = await sendCommand({ type: 'workbench.takeContext' }); if (!context) return;
    showArea(context.view);
    if (Number.isInteger(context.windowId)) {
      query.set('windowId', String(context.windowId)); await windows();
      if ([...elements['window-select'].options].some(option => Number(option.value) === context.windowId)) elements['window-select'].value = String(context.windowId);
      if (!current && typeof context.pikpakLocal === 'boolean') elements['pikpak-local'].checked = context.pikpakLocal;
      if (current && context.windowId !== current.sourceWindowId) message('已选中发起网页所在窗口；当前批次未改绑。可建立新批次，也可继续当前批次。');
    }
  }
  chrome.runtime.onMessage.addListener((event, sender) => {
    if (event.type === 'workbench.context' && sender.id === chrome.runtime.id && !sender.tab && event.tabId === own?.id) takeIntent().catch(error => message(error.message));
  });
  await takeIntent();
} catch (error) { message(error.message); }
