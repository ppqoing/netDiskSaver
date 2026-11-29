import { CLOUD_PLATFORMS, resourceBusy, resourceProtected, groupPreview, targetPath, purchaseExtractionError } from './model.js';
import { fileReady, requiredFileKinds, retryFileKinds, fileNames, fileLabels, localWriteMark } from './file-records.js';
import { sourcePages, pageChoiceLabel, pageScanStatus } from './group-list.js';
import { progressText, saveVerificationLabels } from './display.js';
import {pikpakLocation} from '../lib/pikpak-location.js';

// 组卡和进度列表中的重扫是同一入口，共用提示，避免误以为要先打开原帖。
export const rescanHint = busy => busy ? '批次正在处理，请先暂停后再重扫此页' : '直接读取本组原帖；标签已关也可后台重扫，不会购买或转存';

const platforms = { baidu: '百度', quark: '夸克', pikpak: 'PikPak', xunlei: '迅雷', magnet: '磁力', other:'其他' }; // 链接平台显示名。
const validationLabels = { queued: '待校验', checking: '校验中', valid: '链接可用', failed: '校验未通过', conflict: '提取码冲突', missing_code:'⚠ 缺提取码', incorrect_code:'提取码错误', unavailable:'链接已失效', unconfirmed:'暂无法确认', login_required:'需登录后校验', unsupported: '不支持在线校验' }; // 失败不等于确认失效。

// 从持久页面记录派生购买结果；不依据日志或资源状态猜测，也不把等待购买当作异常。
export function groupPurchaseResults(batch, group) {
  return (batch.pages || []).filter(page => group.pageIds?.includes(page.id)).map(page => {
    const state = page.purchase?.state; // 已提交的未决结果优先，后续扫描提示不得遮盖它。
    const extractFailed = state === 'done' && page.scanIssue === 'purchase_extract_failed'; // 已解锁但提取失败需要补扫，不得引导重复购买。
    const labels = { done: page.purchase?.submittedAt ? '购买成功' : '已解锁，无需购买 / 已提取', failed: '购买失败', unknown: '购买结果未确认，请先核对原帖，勿重复购买', submitted: '购买已提交，等待确认', preparing: '正在准备购买', duplicate: '重复帖子，已跳过购买' };
    const issues = { purchase_not_sent: '购买请求未发送', purchase_window_missing: '购买目标窗口未找到此网页', purchase_window_ambiguous: '购买目标窗口存在多个匹配网页' };
    const scanWarning = !state && (page.status === 'failed' || page.status === 'needs_attention' && (!page.purchaseRequired || !!page.scanIssue));
    const warning = extractFailed || ['failed', 'unknown'].includes(state) || !state && !!issues[page.scanIssue] || scanWarning;
    const scanResult = scanWarning ? '页面扫描待处理' : page.purchaseRequired ? '等待购买'
      : page.status === 'done' && page.purchaseRequired === false ? '无需购买' : '暂无购买记录';
    const text = extractFailed ? '已解锁，提取待处理' : labels[state] || issues[page.scanIssue] || scanResult;
    const reason = (extractFailed ? purchaseExtractionError(page.error) : page.purchase?.message || (warning ? page.error : '')) || ''; // 已解锁只展示提取错误。
    return { pageId: page.id, text, warning, reason, source: page.title || page.url || page.id };
  });
}

// DOM 只写安全文本/属性，不将网页标题或分享链接拼接成 HTML。
function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

// 已完成或提交的任务展示历史目录，其余展示本次将使用的共用目录。
function directoryLabel(row, path) {
  if(row.platform==='pikpak'&&row.mode==='cloud'&&row.pikpakLocationLabel)return row.pikpakLocationLabel;
  const actual=pikpakLocation(row);if(actual)return actual.label;
  return (row.reviewProtected || resourceProtected(row) ? row.mode === 'local' ? '记录目录：' : '已提交目录：' : '本次保存目录：') + path;
}

// 管理页提供消息、草稿和刷新；浮窗移动节点后继续使用同一批真实控件。
export function createGroupView({ drafts, autosave, root, beforeAction, sendCommand, getSelectedWindowId, retryFiles, saveGroup, message, onError, refresh, rerender, sizeText, labels, pageReview = false,
  scanPageNow = async () => { throw new Error('当前页面不支持立即重扫'); }, getPageScanState = () => null, getGroupCard = () => null }) {
  const selectedPageIds = new Map(); // 同组多来源的当前选择跨进度重绘保留，不把操作偷偷落到第一个标签。
  // 原页仅展示后台按权限给出的目录；完整工作台才自行解析跨组任务的目标路径。
  const displayPath = (batch,row) => {const actual=pikpakLocation(row);return actual?actual.path||actual.label:pageReview?row.dirPath:targetPath(batch,row);};

  // 只在有一个来源时自动选择；多个来源必须由用户看见并选定具体标签。
  function selectedPageId(group, pages = []) {
    const options = pages.length ? pages : group.pageIds?.map(id => ({ id })).filter(Boolean) || [];
    const previous = selectedPageIds.get(group.id);
    if (previous && options.some(page => page.id === previous)) return previous;
    if (options.length === 1) { selectedPageIds.set(group.id, options[0].id); return options[0].id; }
    return '';
  }

  // 行内状态优先显示本次按钮发起的即时结果，再回落到持久页面状态。
  function scanState(batch, page) {
    const state = getPageScanState(page.id, batch.id);
    // 新一轮整批扫描会递增 attempts；旧的完成/错误文案不能遮住新的提取中状态。
    if (state && (state.promise || state.kind === 'scanning' || state.attempts == null || state.attempts === page.attempts)) return state;
    return pageScanStatus(page);
  }

  // 生成组顶部的来源选择、立即重扫按钮和结果状态；原网页校准视图不会挂载这组控件。
  function renderPageScanControls(batch, group, busy) {
    const pages = sourcePages(batch, group), controls = node('div', null, 'page-scan-controls');
    if (!pages.length) {
      const unavailable = button('重新扫描此页', () => message('此网页组没有可用的来源页面'), 'rescan-page');
      unavailable.disabled = true; unavailable.title = '没有可重扫的来源页面'; controls.append(unavailable); return controls;
    }
    let select;
    if (pages.length > 1) {
      const target = node('label', '重扫来源', 'page-scan-target');
      select = node('select'); select.name = 'scan-page'; select.setAttribute('aria-label', '选择要重新扫描的页面');
      const placeholder = node('option', '请选择具体页面 / 标签'); placeholder.value = ''; placeholder.disabled = true; select.append(placeholder);
      for (const [index, page] of pages.entries()) {
        const option = node('option', pageChoiceLabel(page, index)); option.value = page.id; select.append(option);
      }
      target.append(select); controls.append(target);
    }
    const initial = selectedPageId(group, pages); if (select) select.value = initial;
    const currentPage = pages.find(page => page.id === initial);
    const status = node('span', currentPage ? scanState(batch, currentPage).text : '请选择要扫描的页面', 'page-scan-status');
    status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    if (currentPage) status.classList.add('state-' + scanState(batch, currentPage).kind);
    controls.append(status);
    const rescan = button('重新扫描此页', async () => {
      const pageId = select?.value || selectedPageId(group, pages);
      if (!pageId) { message('请先选择要重新扫描的具体页面或标签'); select?.focus(); return; }
      // 忙时仍保留按钮，点击后明确提示先暂停；禁止静默排入整批任务。
      if (busy) { message('批次正在处理，请先暂停当前操作'); return; }
      rescan.disabled = true; rescan.textContent = '扫描中…';
      await scanPageNow(pageId, batch.id);
    }, 'rescan-page');
    const pageState = currentPage && scanState(batch, currentPage);
    rescan.disabled = !!pageState?.promise;
    if (pageState?.kind === 'scanning') rescan.textContent = '扫描中…';
    rescan.title = rescanHint(busy);
    controls.append(rescan);
    if (select) select.addEventListener('change', () => {
      selectedPageIds.set(group.id, select.value);
      const selected = pages.find(page => page.id === select.value), state = selected && scanState(batch, selected);
      status.textContent = selected ? state.text : '请选择要扫描的页面';
      status.className = 'page-scan-status' + (selected ? ' state-' + state.kind : '');
      rescan.disabled = !!state?.promise;
      rescan.textContent = state?.kind === 'scanning' ? '扫描中…' : '重新扫描此页';
    });
    return controls;
  }
  // 每个来源单独展示，避免同组成功来源掩盖另一来源的失败或未决结果。
  function purchaseResults(batch, group) {
    const section = node('div', null, 'purchase-results'); section.setAttribute('aria-live', 'polite');
    const results = groupPurchaseResults(batch, group);
    for (const result of results) {
      const prefix = results.length > 1 ? `来源 ${section.childElementCount + 1}：` : '';
      section.append(node('p', prefix + result.text + (result.reason ? ' · ' + result.reason : ''), 'purchase-result' + (result.warning ? ' purchase-warning' : '')));
    }
    return section;
  }
  // 输入期间仅替换结果区，不触碰焦点、未保存字段或编辑草稿。
  function updatePurchases(batch, onlyCard) {
    for (const card of onlyCard ? [onlyCard] : root.querySelectorAll('.resource-group')) {
      const group = batch.groups.find(item => item.id === card.dataset.groupId);
      const section = card.querySelector('.purchase-results');
      if (group && section) {
        section.replaceWith(purchaseResults(batch, group));
        card.classList.toggle('purchase-group-warning', groupPurchaseResults(batch, group).some(result => result.warning));
      }
    }
  }
  // 进度变化只更新标题旁的徽标；输入中的字段、焦点和组内滚动位置保持原样。
  function updateProgress(batch, card) {
    const value = batch.groupProgress;
    if (!card || !value) return;
    const number = card.querySelector('.group-number'), badge = card.querySelector('.group-progress');
    number.textContent = '组 ' + batch.groupNumber;
    badge.textContent = [progressText(value), value.active && '进行中 ' + value.active,
      value.confirming && '待云端确认 ' + value.confirming, value.attention && '需处理 ' + value.attention].filter(Boolean).join(' · ');
    badge.classList.toggle('progress-warning', !!value.attention);
    card.classList.toggle('cloud-check-warning', !!value.attention && ['verifySaved','auto','groupSave'].includes(value.stage));
  }
  function button(text, callback, className) {
    const element = node('button', text, className); element.type = 'button';
    element.addEventListener('click', async () => { try { await callback(); } catch (error) { await onError(error); } });
    return element;
  }
  // 草稿记录开始编辑时的版本，后台刷新不得替换正在输入的字段。
  function field(key, caption, value, draftKey, version, disabled = false, choices) {
    const label = node('label', caption), input = node(choices ? 'select' : 'input'); input.name = key;
    if (choices) for (const [id, text, unavailable] of choices) {
      const option = node('option', text); option.value = id; option.disabled = !!unavailable; input.append(option);
    }
    input.value = drafts.get(draftKey)?.patch[key] ?? value ?? ''; input.disabled = disabled;
    input.addEventListener('input', () => {
      if (draftKey.startsWith('add:')) {
        if (!drafts.has(draftKey)) drafts.set(draftKey, { version, patch: {} });
        drafts.get(draftKey).patch[key] = input.value;
      } else {
        autosave.edit(draftKey, key, input.value, value);
        if (choices) autosave.flush().catch(onError);
      }
    });
    input.addEventListener('change', () => { if (!draftKey.startsWith('add:')) autosave.flush().catch(onError); });
    label.append(input); return label;
  }
  // 状态原地更新，不能为了显示“已保存”重建正在输入的节点。
  function updateState(key) {
    const state = autosave.state(key), text = { pending: '等待自动保存…', saving: '正在自动保存…', saved: '已自动保存', error: state.error }[state.status];
    for (const element of root.querySelectorAll('[data-autosave-key]')) if (element.dataset.autosaveKey === key) {
      element.textContent = text; element.classList.toggle('save-error', state.status === 'error');
    }
  }
  // 输入框保持焦点时不重建整组，仍原地刷新目录提示，不能让自动保存后的路径继续显示旧值。
  function updatePaths(batch, scope = root, resources = batch.resources) {
    const rows = new Map(resources.map(row => [row.id, row])); // 重复来源卡片共用同一任务路径。
    for (const card of scope.querySelectorAll('.resource-card')) {
      const row = rows.get(card.dataset.resourceId), label = card.querySelector('.destination-path');
      if (!row || !label) continue;
      const path = displayPath(batch, row); label.textContent = directoryLabel(row, path);
      const note = card.querySelector('.duplicate-note');
      if (note && !pageReview) {
        const owner = batch.groups.find(group => group.id === row.groupId);
        note.textContent = `重复链接：与“${owner?.name || '首次来源'}”共用一次处理结果。实际目录：${path}`;
      }
    }
  }
  function saveStatus(key) {
    const state = autosave.state(key), element = node('span', state.status === 'error' ? state.error : state.status === 'saved' ? '已自动保存' : '等待自动保存…', 'muted autosave-state');
    element.dataset.autosaveKey = key; return element;
  }
  // 只有明确的失效提示才标记失效，登录/网络/提取码问题仍显示校验未通过及原因。
  function availability(row) {
    const validation = row.validation;
    if (validation?.status === 'failed' && /^(?:链接|分享)(?:已失效|已过期|已取消|不存在)(?:[，。；]|$)/.test(validation.message || '')) return '链接已失效';
    return validationLabels[validation?.status] || '未校验';
  }
  function modes(platform, automatic = false) {
    return [...(automatic ? [['', '自动（按批次规则）']] : []), ['cloud', '保存到网盘', platform && !CLOUD_PLATFORMS.has(platform)], ['local', '本地记录'], ['skip', '跳过']];
  }
  // 跳转、复制路径与补写文件只在完整工作台提供，原页专注于校准。
  function addWorkbenchActions(actions, group, row, busy) {
    for (const [target, text] of [['source', '原帖'], ['share', '打开链接'], ['destination', '网盘位置']]) {
      const jump = button(text, () => sendCommand({ type: 'batch.jump', resourceId: row.id, pageId: group.pageIds[0], target }));
      jump.disabled = target === 'share' && !/^https?:\/\//i.test(row.url) || target === 'destination' && !CLOUD_PLATFORMS.has(row.platform); actions.append(jump);
    }
    actions.append(button('复制链接', () => navigator.clipboard.writeText(row.url)), button('复制路径', async () => {
      await beforeAction();
      const { batch: latest } = await sendCommand({ type: 'batch.get' });
      const current = latest.resources.find(item => item.id === row.id);
      if (!current) throw new Error('该链接已移除，请刷新列表');
      const actual=pikpakLocation(current);
      if(actual&&!actual.path)throw Error('还没有完整的 PikPak 目录路径，可点「网盘位置」定位');
      await navigator.clipboard.writeText(actual?actual.path:targetPath(latest,current));
    }));
    const retryKinds = retryFileKinds(row);
    if (!retryKinds.length) return;
    const retry = button('重试保存到文件', async () => {
      await beforeAction();
      if (retryKinds.some(kind => ['unknown', 'writing'].includes(row.fileWrites?.[kind]?.status)) &&
        !window.confirm('上次文件写入结果不明。请确认仍选择原来的文件；重试会先核对已有记录，再补写缺失项。不会重新转存网盘。')) return;
      await retryFiles(row.id); message('文件保存已检查，请查看链接旁的各文件状态；待授权时先选择对应文件');
    }, 'retry-file');
    retry.disabled = busy || retryKinds.every(kind => row.fileWrites?.[kind]?.status === 'written');
    retry.title = '仅补写此链接未成功的本地文件，已保存的目标会跳过'; actions.append(retry);
  }
  // 每条链接一行主体：URL、网盘名称、可用状态和大小相邻，密码/方式独立编辑。
  function renderResource(batch, group, row, busy) {
    const card = node('article', null, 'resource-card'); card.dataset.resourceId = row.id;
    const locked = busy || resourceBusy(row), protectedRow = row.reviewProtected || resourceProtected(row); // 保存后不再允许修改请求参数。
    const saveDirectory = displayPath(batch, row);
    const address = node('div', null, 'link-address');
    const linkLocked = locked || protectedRow || (pageReview && row.reviewShared); // 共享链接不能在原页无意改到其他组。
    address.append(field('url', '资源链接', row.url, row.id, row.version, linkLocked));
    const meta = node('div', null, 'link-meta');
    const readingName = row.validation?.status === 'checking' || row.status === 'validating'; // 校验期间不展示旧名称。
    const resourceName = node('span', row.resourceName ? '资源：' + row.resourceName : readingName ? '资源名称读取中' : '资源名称未获取', 'badge resource-name');
    resourceName.title = row.resourceName || '校验后显示网盘实际文件或文件夹名称'; // 长名称可悬停查看全文。
    meta.append(node('span', platforms[row.platform], 'badge'), resourceName, node('span', availability(row), 'badge validation-result state-' + (row.validation?.status || 'unknown')), node('span', sizeText(row.size), 'badge size-badge'));
    meta.append(node('span', (row.status === 'cloud_saved' && row.saveVerification?.source === 'destination' && row.saveVerification.status !== 'confirmed' ? '历史处理：' : '处理：') + (labels[row.status] || row.status), 'badge save-state'));
    if (row.saveVerification) {
      const check = row.saveVerification, badge = node('span', '网盘核验：' + (check.source !== 'destination' ? '旧记录，未核对目录' : saveVerificationLabels[check.status] || '无法核对'), 'badge save-verification');
      badge.classList.toggle('progress-warning', !['confirmed','queued','checking','not_submitted'].includes(check.status));
      badge.title = [check.message, check.checkedAt && new Date(check.checkedAt).toLocaleString()].filter(Boolean).join(' · ');
      meta.append(badge);
    }
    // 本地入库和文件真正落盘分开显示，两个目标不会再共用一个成功标记。
    if (row.mode === 'local' || fileReady(row) || row.fileWrites?.mapping?.status && row.fileWrites.mapping.status !== 'none') {
      const mark = localWriteMark(row), text = {pending:'未写入本地',partial:'部分写入本地',written:'已写入本地'}[mark];
      const badge = node('span',text,'badge local-write-mark state-' + mark);
      badge.title = requiredFileKinds(row).includes('other') ? '以映射文件和第三方链接文件两者的实际结果为准' : '显示资源映射的写入状态，与网盘转存结果无关';
      meta.append(badge);
    }
    for (const kind of requiredFileKinds(row)) {
      if (!fileReady(row) && (!row.fileWrites?.[kind]?.status || row.fileWrites[kind].status === 'none')) continue;
      const entry = row.fileWrites?.[kind] || { status: 'pending' };
      const status = node('span', fileNames[kind] + '：' + (fileLabels[entry.status] || entry.status), 'badge file-state state-' + entry.status);
      status.dataset.fileKind = kind; status.title = entry.error || ''; meta.append(status);
    }
    if (row.validation?.checkedAt) meta.title = '最近校验：' + new Date(row.validation.checkedAt).toLocaleString();
    address.append(meta); card.append(address);
    const fields = node('div', null, 'link-fields');
    fields.append(field('pwd', '提取码', row.pwd, row.id, row.version, linkLocked), field('mode', '处理方式', row.mode, row.id, row.version, linkLocked, modes(row.platform)));
    card.append(fields);
    const reasons = [row.validation?.message, row.saveVerification?.source === 'destination' && row.saveVerification.message, row.error, row.size?.status !== 'complete' && row.size?.reason].filter(Boolean); // 每条链接解释独立错误，不污染组的其他链接。
    for (const kind of requiredFileKinds(row)) if (row.fileWrites?.[kind]?.error) reasons.push(fileNames[kind] + '：' + row.fileWrites[kind].error);
    if (row.passwordCandidates?.length > 1) reasons.push('候选提取码：' + row.passwordCandidates.join(' / '));
    if (row.chunks?.length) reasons.push(`已确认 ${row.chunks.filter((chunk) => chunk.status === 'confirmed').length}/${row.chunks.length} 段`);
    if (reasons.length) card.append(node('p', [...new Set(reasons)].join(' · '), 'reason'));
    if (!pageReview || row.groupId === group.id) card.append(node('p', directoryLabel(row, saveDirectory), 'muted destination-path'));
    if (pageReview && row.reviewShared) card.append(node('p', '多个网页共用此链接，请到工作台修改链接参数。移除只影响本页关联。', 'muted'));
    else if (row.groupId !== group.id) {
      const owner = batch.groups.find((item) => item.id === row.groupId);
      card.append(node('p', `重复链接：与“${owner?.name || '首次来源'}”共用一次处理结果。实际目录：${saveDirectory}`, 'muted duplicate-note'));
    } else if (!pikpakLocation(row) && protectedRow && row.dirPath !== group.dirPath) card.append(node('p', '历史记录保留原目录，不会重新转存或移动文件。', 'muted'));
    // 多个顶层项各保留自己的官网定位入口，不能让最后一项的位置覆盖前面的文件。
    if(!pageReview&&row.platform==='pikpak'&&row.mode==='cloud'&&row.chunks?.length>1){
      const details=node('details'),seen=new Set();details.append(node('summary','查看各文件的实际位置'));
      for(const c of row.chunks){const d=c.receipt?.destination;if(!d?.fileId||seen.has(d.fileId))continue;seen.add(d.fileId);
        const info=pikpakLocation({...row,destination:d}),line=node('p'),link=node('a',(d.fileName||'官网回执文件')+' · '+info.label);
        link.href=info.url;link.target='_blank';link.rel='noopener noreferrer';line.append(link);details.append(line);}
      if(seen.size)card.append(details);
    }
    const actions = node('div', null, 'row-actions');
    actions.append(saveStatus(row.id), button('撤销未保存修改', async () => { autosave.discard(row.id); await refresh(true); }));
    if (!pageReview) addWorkbenchActions(actions, group, row, busy);
    const remove = button('移除链接', async () => {
      await beforeAction();
      const { batch: latest } = await sendCommand({ type: 'batch.get' });
      await sendCommand({ type: 'batch.resourceRemove', resourceId: row.id, groupId: group.id, version: pageReview ? row.version : latest.resources.find((item) => item.id === row.id).version });
      drafts.delete(row.id); message('链接已从本网页组移除；重扫不会自动恢复，未删除网盘或文本文件'); await refresh(true);
    }, 'remove-row danger');
    remove.disabled = locked || protectedRow; remove.title = protectedRow ? '已保存或提交项保留追踪，不能移除' : '只移除当前网页组中的链接'; actions.append(remove);
    card.append(actions); return card;
  }
  // 新链接草稿也属于该网页组，刷新和切换浮窗不能丢失输入。
  function renderAddForm(group, busy) {
    const key = 'add:' + group.id, draft = drafts.get(key), form = node('div', null, 'add-link-form');
    form.append(field('url', '新增资源链接', '', key, draft.version, busy), field('pwd', '提取码（可空）', '', key, draft.version, busy), field('mode', '处理方式', '', key, draft.version, busy, modes('', true)));
    const add = button('添加链接', async () => {
      await autosave.flush();
      const value = drafts.get(key);
      const { batch: latest } = await sendCommand({ type: 'batch.get' });
      await sendCommand({ type: 'batch.resourceAdd', groupId: group.id, version: latest.groups.find((item) => item.id === group.id).version, patch: value.patch });
      drafts.delete(key); message('链接已添加，继承本网页的共用信息和目录'); await refresh(true);
    }, 'add-link'); add.disabled = busy;
    form.append(add, button('取消添加', () => { drafts.delete(key); rerender(); })); return form;
  }
  function renderGroup(batch, group, rows, busy, includeRows = true) {
    const card = node('section', null, 'resource-group'); card.dataset.groupId = group.id;
    card.classList.toggle('large-resource-group', rows.length >= 50); // 超长组供屏外延迟布局，仍保留全部可编辑行。
    card.classList.toggle('purchase-group-warning', groupPurchaseResults(batch, group).some(result => result.warning));
    const heading = node('div', null, 'group-heading');
    if (batch.groupNumber) heading.append(node('span', '', 'badge group-number'));
    heading.append(node('h2', group.name, 'group-title'), node('span', rows.length + ' 条链接', 'badge'));
    const missing = rows.filter(row=>row.validation?.status === 'missing_code').length;
    if (missing) { card.classList.add('missing-code-group'); heading.append(node('strong','⚠ 缺提取码：'+missing+' 条','badge group-missing-code')); }
    if (batch.groupProgress) heading.append(node('span', '', 'badge group-progress'));
    const pageId = !pageReview && group.pageIds[0]; // 既有原帖/弹窗入口保持原来的首来源行为；只有立即重扫要求显式选择。
    if (!pageReview) {
      const save = button('保存到网盘', async () => {
        try {
          const hint = await saveGroup(group.id,batch.id,save.ownerDocument);
          const output = (getGroupCard(group.id) || card).querySelector('.manual-save-note');
          if (hint && output) output.textContent = hint;
        } catch (error) {
          const output = (getGroupCard(group.id) || card).querySelector('.manual-save-note');
          if (output) output.textContent = error.message;
          throw error;
        }
      }, 'save-group-cloud');
      save.title = '随时手动保存本组分享；已有记录可核对后再存，其他任务进行时会排队。';
      heading.append(save);
      // 点击时读取当前重扫来源；没有明确选择时仍沿用原来的首来源行为。
      heading.append(button('打开原网页', () => {
        const selected = selectedPageIds.get(group.id), target = group.pageIds.includes(selected) ? selected : pageId;
        return sendCommand({ type: 'batch.jump', pageId: target, target: 'panel' });
      }, 'open-source'));
      const probe = button('只检测购买弹窗', async () => {
        probe.disabled = true; message('正在检测这个原帖；休眠时自动唤醒并等待加载（最多 30 秒），随后观察弹窗（最多 45 秒），不会确认购买…');
        try {
          const selectedWindowId = getSelectedWindowId(); // 点击时取值，已渲染的组也使用当前选择。
          const { report } = await sendCommand({ type: 'batch.probeDialog', batchId: batch.id, pageId, selectedWindowId });
          message(report.text); await refresh(true);
        }
        finally { probe.disabled = busy; }
      }, 'probe-dialog');
      probe.disabled = busy; probe.title = '只在原窗口或选定窗口匹配原帖，自动唤醒休眠页；不确认购买，不主动刷新已加载页面，不转存。'; heading.append(probe);
      heading.append(renderPageScanControls(batch, group, busy));
    }
    const add = button('新增链接', () => { const key = 'add:' + group.id; if (!drafts.has(key)) drafts.set(key, { version: group.version, patch: {} }); rerender(); }, 'new-link');
    const remove = button('删除组', async () => {
      await autosave.flush();
      const { batch: latest } = await sendCommand({ type: 'batch.get' });
      const selected = latest.groups.find((item) => item.id === group.id);
      if (!selected) throw new Error('该网页组已删除');
      if (!window.confirm(`删除网页组“${selected.name}”及其独占链接记录？\n仅删除本批次记录，不删除网盘文件、文本文件或真实标签页；其他网页仍引用的链接会保留。`)) return;
      await sendCommand({ type: 'batch.groupRemove', groupId: group.id, version: selected.version, confirmDelete: true });
      drafts.delete('add:' + group.id); message('网页组已删除，网盘和文本文件保持不变'); await refresh(true);
    }, 'remove-group danger'); remove.disabled = busy || rows.some(resourceBusy);
    add.disabled = busy; heading.append(add); if (!pageReview) heading.append(remove);
    card.append(heading); if (!pageReview) {
      const note=node('p',group.manualSave?.message || '', 'manual-save-note'); note.setAttribute('role','status');
      card.append(note,node('p', group.url, 'source-url muted'));
    }
    updateProgress(batch, card);
    if (batch.pages) card.append(purchaseResults(batch, group));
    const report = !pageReview && batch.pages?.find(item => item.id === pageId)?.dialogProbe;
    if (report) card.append(node('p', '最近弹窗检测：' + report.text, 'probe-result muted'));
    const owned = batch.resources.filter((row) => row.groupId === group.id), locked = busy || owned.some(resourceBusy); // 引用其他组的链接不会重写其保存目录。
    const key = 'group:' + group.id, fields = node('div', null, 'edit-grid group-fields');
    const nameField = field('name','共用资源名',group.name,key,group.version,locked), preview = node('output','保存位置：'+groupPreview(batch,group),'group-path-preview');
    nameField.addEventListener('input',event=>{ const name=event.target.value; if (group.generatedPath) preview.textContent='保存位置：'+groupPreview(batch,{...group,name}); });
    fields.append(nameField,field('archivePwd','共用解压密码（仅记录）',group.archivePwd,key,group.version,locked),preview);
    card.append(fields);
    const controls = node('div', null, 'group-actions'); controls.append(saveStatus(key), button('撤销未保存修改', async () => { autosave.discard(key); await refresh(true); })); card.append(controls);
    if (drafts.has('add:' + group.id)) card.append(renderAddForm(group, busy));
    const list = node('div', null, 'group-links');
    if (includeRows) for (const row of rows) list.append(renderResource(batch, group, row, busy));
    if (includeRows && !rows.length) list.append(node('p', '此网页暂无线索，可点击“新增链接”手动补充。', 'muted'));
    card.append(list); return card;
  }
  // 只换共用字段和组操作，保留长列表本身及未变化的行节点。
  function updateGroup(card, batch, group, rows, busy) {
    const replacement = renderGroup(batch, group, rows, busy, false), list = card.querySelector('.group-links');
    for (const child of [...card.children]) if (child !== list) child.remove();
    for (const child of [...replacement.children]) if (!child.classList.contains('group-links')) card.insertBefore(child, list);
    card.className = replacement.className;
  }
  // 只更新指定组顶部的页面状态和按钮，不遍历或重建其他组，也不抢走当前输入焦点。
  function updateScanState(batch, pageId) {
    const busy = ['running', 'waiting', 'pausing', 'stopping'].includes(batch.status);
    const group = batch.groups.find(item => item.pageIds?.includes(pageId)), card = group && getGroupCard(group.id), controls = card?.querySelector('.page-scan-controls');
    if (!group || !card || !controls) return;
    const pages = sourcePages(batch, group), select = controls.querySelector('select[name="scan-page"]');
    const selected = pages.find(page => page.id === (select?.value || selectedPageId(group, pages))), state = selected && scanState(batch, selected);
    const status = controls.querySelector('.page-scan-status');
    if (status) {
      status.textContent = selected ? state.text : '请选择要扫描的页面';
      status.className = 'page-scan-status' + (selected ? ' state-' + state.kind : '');
    }
    const rescan = controls.querySelector('.rescan-page');
    if (rescan) {
      rescan.disabled = !pages.length || !!state?.promise;
      rescan.textContent = state?.kind === 'scanning' ? '扫描中…' : '重新扫描此页';
      rescan.title = rescanHint(busy);
    }
  }
  // 焦点行保留两个输入区域，只同步状态、目录、提示和操作，输入值在失焦后再更新。
  function updateResource(card, batch, group, row, busy) {
    const replacement = renderResource(batch, group, row, busy);
    card.querySelector('.link-meta').replaceWith(replacement.querySelector('.link-meta'));
    for (const child of [...card.children]) if (!child.matches('.link-address,.link-fields')) child.remove();
    for (const child of [...replacement.children]) if (!child.matches('.link-address,.link-fields')) card.append(child);
  }
  return { renderGroup, renderResource, updateGroup, updateResource, updateState, updatePaths, updatePurchases, updateProgress, updateScanState };
}
