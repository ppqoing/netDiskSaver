import { fileLinkKey, localWriteMark, normalizeFileWrites, requiredFileKinds, recordLine, syncFileStatus } from './file-records.js';
import { resourceBusy, hasSubmitted, lockTargetPath, pageKey } from './model.js';
import { detachGroups } from './resource-groups.js';
import { appendLog } from './activity-log.js';

// 本地记录不需要请求网盘；冲突、在途或存在历史云端提交的行仍留给用户核对。
const canRecord = row => row.mode === 'local' && ['pending_validation','ready'].includes(row.status) &&
  !resourceBusy(row) && !hasSubmitted(row) && !(row.passwordCandidates?.length > 1);
const ready = row => row.mode === 'cloud' && row.status === 'cloud_saved' || row.mode === 'local' && row.status === 'local_saved'; // 业务完成才可补写全部目标；记录映射不代表业务完成。

// “追加新标签”按原标签号及原网址排除已清理来源；新开的同网址标签仍可手工追加。
export const localTabKey = (tabId,url) => JSON.stringify([tabId,pageKey(url)]);

// 固定整行文本，并在实际写入前持久标记。用户更换文件后也会在这次选中的文件中重新核对。
export function prepareLocalFiles(batch) {
  const lines = {mapping:[],other:[]};
  for (const row of batch.resources) {
    if (canRecord(row)) {
      lockTargetPath(batch,row); row.status = 'local_saved'; row.error = ''; row.version++;
    }
    const writes = normalizeFileWrites(row);
    const completed = ready(row); // 未转存、失败、待确认、跳过也写映射，但不伪造完成时间、状态或云端回执。
    if (completed) row.recordedAt ||= NSParser.nowStr();
    else writes.mapping.linkKey = fileLinkKey(row);
    for (const kind of completed ? requiredFileKinds(row) : ['mapping']) {
      const entry = writes[kind];
      entry.line ||= recordLine(row,kind); entry.status = 'writing'; entry.error = '';
      lines[kind].push(entry.line);
    }
    syncFileStatus(row);
  }
  return lines;
}

// 同一租约下每个文件单独提交或报错；另一个文件的成功状态不受影响。
export function acknowledgeLocalFile(batch, kind, state, reason) {
  if (!['mapping','other'].includes(kind) || !['written','needs_permission','unknown'].includes(state)) throw new Error('无效的文件写入结果');
  for (const row of batch.resources) {
    const entry = row.fileWrites?.[kind];
    if (entry?.status !== 'writing') continue;
    Object.assign(entry,{status:state, error:String(reason || '').slice(0,500),updatedAt:new Date().toISOString()});
    syncFileStatus(row);
  }
}

// 清理只在用户发起的整批写入结束后执行，对最新全部来源和文件回执判断，不按当前筛选或拥有者推断。
export function finishLocalFiles(batch) {
  if (batch.resources.some(row => row.fileStatus === 'writing')) throw new Error('仍有文件未回报写入结果，不能清理网页组');
  const mappingTotal = batch.resources.length, mappingWritten = batch.resources.filter(row => row.fileWrites?.mapping?.status === 'written').length;
  const written = batch.resources.filter(row => localWriteMark(row) === 'written').length; // 映射成功与双文件齐全分别统计，清组前冻结本轮分母。
  const pages = new Map(batch.pages.map(page => [page.id,page])), byPage = new Map(), removable = new Set(), nonempty = new Set();
  for (const group of batch.groups) {
    if (group.pageIds.length && group.pageIds.every(id => {
      const page = pages.get(id);
      return page?.status === 'done' && !page.purchaseRequired && (!page.purchase || ['done','duplicate'].includes(page.purchase.state));
    })) removable.add(group.id);
    for (const id of group.pageIds) byPage.set(id,group.id);
  }
  for (const row of batch.resources) for (const source of row.sources || []) {
    const id = byPage.get(source.pageId); nonempty.add(id);
    if (row.mode !== 'local' || row.status !== 'local_saved' || localWriteMark(row) !== 'written' || resourceBusy(row) || hasSubmitted(row)) removable.delete(id);
  }
  for (const id of removable) if (!nonempty.has(id)) removable.delete(id);
  // 已明确要另存网盘的组仍需保留，不能在等待文件租约时被纯本地清理删掉。
  for (const job of batch.manualSaveQueue || []) removable.delete(job.groupId);
  const blocked = batch.resources.filter(row => row.mode === 'local' && !ready(row)).length;
  if (removable.size) {
    const excluded = new Set(batch.archivedLocalTabs || []);
    for (const page of batch.pages) if (removable.has(byPage.get(page.id))) excluded.add(localTabKey(page.tabId,page.url));
    batch.archivedLocalTabs = [...excluded];
    detachGroups(batch,removable);
  }
  const report = {mappingWritten,mappingTotal,written,pending:mappingTotal-written,blocked,removedGroups:removable.size,at:new Date().toISOString()};
  batch.lastLocalFiles = report;
  appendLog(batch,{stage:'本地文件',level:report.pending || blocked ? 'warn' : 'info',message:localFilesSummary(report)});
  return report;
}

// 顶部结果和持久日志使用同一组实际计数，清组后仍能看到刚才写了多少。
export function localFilesSummary(report) {
  const mapping = report.mappingTotal == null ? '' : `资源映射：${report.mappingWritten}/${report.mappingTotal} 条；`; // 旧批次未统计映射总数，不补造数字。
  return mapping + `已写入本地 ${report.written} 条，待补写 ${report.pending} 条` +
    (report.blocked ? `，需先处理 ${report.blocked} 条本地链接` : '') + `；已移除 ${report.removedGroups} 个纯本地组。`;
}
