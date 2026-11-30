import { resourceBusy, resourceProtected } from './model.js';
import { groupPurchaseResults } from './group-view.js';
import { progressStage, progressRun, stageProgress } from './display.js';

// 按网页组声明的 pageIds 取回来源标签，顺序稳定且不会悄悄替换成第一个页面。
export function sourcePages(batch, group) {
  const pages = new Map((batch?.pages || []).map(page => [page.id, page]));
  return (group?.pageIds || []).map(pageId => pages.get(pageId)).filter(Boolean);
}

// 组合标题、地址和标签编号，让同组的多个来源可以被用户明确区分。
export function pageChoiceLabel(page, index = 0) {
  const title = String(page?.title || page?.url || `页面 ${index + 1}`).trim();
  const url = String(page?.url || '').trim();
  const tab = Number.isInteger(page?.tabId) ? ` · 标签 ${page.tabId}` : '';
  return `页面 ${index + 1}：${title}${url && url !== title ? ` · ${url}` : ''}${tab}`;
}

// 将后台页面状态转换为组内可读的重扫状态，错误原因始终保留在行内。
export function pageScanStatus(page) {
  if (page?.status === 'loading') return { kind: 'scanning', text: '正在扫描此页…' };
  if (page?.status === 'failed') return { kind: 'error', text: `扫描失败：${page.error || '未获取页面结果'}` };
  if (page?.status === 'needs_attention') return { kind: 'error', text: `扫描需处理：${page.error || '请核对原帖后重扫'}` };
  if (page?.status === 'done') return { kind: 'result', text: '此页扫描完成' };
  return { kind: 'pending', text: '尚未扫描此页' };
}

// 状态键同时绑定批次和页面，切换历史批次时旧回包不能污染新页面。
export function pageScanKey(batchId, pageId) {
  return `${batchId}:${pageId}`;
}

// 对一个批次快照只遍历一次来源关系。每组的视图只引用本组页面、所属资源及共享链接的拥有组。
export function groupSlices(batch) {
  const byGroup = new Map(), byPage = new Map();
  const stage = progressStage(batch), runId = progressRun(batch, stage); // 全批共用当前阶段，局部组不会提前切换单位。
  for (const [index, group] of batch.groups.entries()) {
    const slice = { group, rows: [], owners: new Set([group.id]),
      view: { id: batch.id, groupNumber:index + 1, settings: batch.settings, groups: [group], pages: [], resources: [] } };
    byGroup.set(group.id, slice);
    for (const id of group.pageIds) byPage.set(id, slice);
  }
  for (const page of batch.pages) byPage.get(page.id)?.view.pages.push(page);
  for (const row of batch.resources) {
    const owner = byGroup.get(row.groupId);
    owner?.view.resources.push(row); // 字段锁由所有拥有的链接决定，不受当前筛选影响。
    const visibleIn = new Set(row.sources.map(source => byPage.get(source.pageId)));
    for (const slice of visibleIn) if (slice) {
      slice.rows.push(row);
      if (owner && !slice.owners.has(row.groupId)) {
        slice.owners.add(row.groupId); slice.view.groups.push(owner.group);
      }
    }
  }
  for (const {view,rows,group} of byGroup.values()) {
    const progressRows = stage === 'groupSave' ? batch.groupSave?.groupId === group.id ? rows : [] : view.resources;
    view.groupProgress = stageProgress(stage, view.pages, progressRows, runId);
  }
  return byGroup.values();
}

// 只比较卡片用到的数据，不把整批快照、日志或转存回执留在 DOM 缓存里。
export function cardSignature({ group, view }, rows, busy, adding) {
  return JSON.stringify([view.id, group, busy, adding, rows.length, rows.filter(r=>r.validation?.status==='missing_code').length, groupPurchaseResults(view, group), view.pages.find(p => p.id === group.pageIds[0])?.dialogProbe?.text,
    view.resources.some(resourceBusy), view.resources.some(resourceProtected), rows.some(resourceBusy)]);
}

// 行进度独立比较；共享拥有者的名称和目录变化也必须更新引用行。
export function rowSignature(row, view, busy) {
  const owner = view.groups.find(group => group.id === row.groupId);
  return JSON.stringify([busy, owner?.name, owner?.dirPath, row.id, row.groupId, row.version, row.status, row.platform, row.url, row.pwd, row.mode,
    row.dirPath, row.error, row.resourceName, row.size, row.validation, row.saveVerification, row.passwordCandidates, resourceProtected(row),
    row.chunks?.map(chunk => chunk.status), row.fileStatus, Object.entries(row.fileWrites || {}).map(([key, value]) => [key, value.status, value.error])]);
}
