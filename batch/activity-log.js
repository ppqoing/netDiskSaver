import { fileNames, fileLabels } from './file-records.js';
import { saveVerificationLabels } from './display.js';

const labels = { draft: '待开始', running: '处理中', waiting: '等待确认/退避', completed: '本轮结束', paused: '已暂停', pausing: '暂停中', stopping: '停止中', stopped: '已停止',
  queued: '排队', loading: '提取中', done: '已扫描', skipped: '已跳过', purchasing: '购买中', pending_validation: '待校验', validating: '校验中', ready: '就绪', saving: '保存中',
  pending_confirmation: '待远端确认', cloud_saved: '云端已确认', local_saved: '本地已记录', failed: '失败', needs_attention: '需处理', checking: '校验中', valid: '可用', conflict: '提取码冲突', unsupported: '不支持校验',
  written: '文本已追加', writing: '文本写入中', unknown: '文本结果待核对', needs_permission: '文本待授权', pending: '文本待追加' }; // 日志使用中文状态，不直接输出内部对象。

// 购买子阶段只说明已知事实；授权不代表扣费，解锁不代表已经完成提取。
const purchaseLabels = { preparing: '正在准备原页和购买弹窗', submitted: '已获授权，等待站点返回结果', done: '已解锁，等待页面提取',
  failed: '购买失败', unknown: '购买结果待核对，请勿重复购买', duplicate: '重复帖子，已跳过购买' };

// 日志不需要完整 URL 或凭据；同时移除结构化凭据及当前批次中已知的密码。
export function safeLogText(value, batch) {
  let text = String(value || '').replace(/https?:\/\/[^\s<>"']+/gi, '[链接]')
    .replace(/(?:cookie|authorization)\s*[:=]\s*[^\r\n]+/gi, '[登录凭据已隐藏]')
    .replace(/(["']?(?:\w*token|randsk|skey|password|pwd|passcode|bdstoken)["']?\s*[:=]\s*)["']?[^\s,;&}"']+["']?/gi, '$1[已隐藏]');
  const secrets = new Set([...(batch?.resources || []).flatMap((row) => [row.pwd, row.archivePwd, ...(row.passwordCandidates || [])]), ...(batch?.groups || []).map((group) => group.archivePwd)]);
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(String(secret)).join('[密码已隐藏]');
  return text.replace(/[\r\n\t]+/g, ' ').slice(0, 500);
}

// 白名单保存日志字段，每个批次最多保留最近 1000 条，避免几百页任务无限膨胀。
export function appendLog(batch, entry) {
  batch.logs ||= [];
  batch.logs.push({ id: crypto.randomUUID(), at: new Date().toISOString(), level: ['info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info',
    stage: safeLogText(entry.stage || '操作', batch).slice(0, 40), message: safeLogText(entry.message, batch),
    pageId: String(entry.pageId || '').slice(0, 80), resourceId: String(entry.resourceId || '').slice(0, 80) });
  if (batch.logs.length > 1000) batch.logs = batch.logs.slice(-1000);
  return batch;
}

// 在持久化边界记录真正发生的状态变化，后台休眠或控制台关闭不会丢失阶段结果。
export function recordChanges(before, next) {
  if (!next.settings || !Array.isArray(next.pages) || !Array.isArray(next.resources)) return;
  const log = (entry) => appendLog(next, { ...entry, message: safeLogText(entry.message, before) }); // 旧密码变化后也不能泄漏。
  if (before.status !== next.status || before.mode !== next.mode) log({ stage: '任务', message: `${({ scan: '扫描', validate: '校验', purchase: '购买', auto: '自动处理', groupSave:'本组转存', verifySaved:'网盘保存核验' })[next.mode] || '任务'}：${labels[next.status] || next.status}` });
  if (JSON.stringify(before.settings) !== JSON.stringify(next.settings)) log({ stage: '设置', message: '批次规则已自动保存' });
  const oldPages = new Map((before.pages || []).map((page) => [page.id, page]));
  for (const page of next.pages) {
    const old = oldPages.get(page.id);
    if (!old || old.status !== page.status || old.error !== page.error || old.purchase?.state !== page.purchase?.state) log({
      stage: old?.purchase?.state !== page.purchase?.state || page.scanIssue?.startsWith('purchase_window_') ? '购买' : '扫描', pageId: page.id, // 选窗匹配失败也属于购买日志。
      level: page.status === 'failed' || page.purchase?.state === 'failed' ? 'error' : page.status === 'needs_attention' ? 'warn' : 'info',
      message: `${old?.purchase?.state !== page.purchase?.state ? purchaseLabels[page.purchase?.state] || labels[page.status] || page.status : labels[page.status] || page.status}${page.error || (page.purchase?.state === 'failed' && page.purchase.message) ? '：' + (page.error || page.purchase.message) : ''}` });
  }
  const oldRows = new Map((before.resources || []).map((row) => [row.id, row]));
  const added = next.resources.filter((row) => !oldRows.has(row.id));
  if (added.length) log({ stage: '提取', pageId: added[0].sources?.[0]?.pageId, message: `新增 ${added.length} 条资源链接` });
  for (const row of next.resources) {
    const old = oldRows.get(row.id); if (!old) continue;
    const context = { resourceId: row.id, pageId: row.sources?.[0]?.pageId };
    const check = row.saveVerification; // 每轮只记录最终核验结论；查询异常不冒充转存失败。
    if (check && !['queued','checking'].includes(check.status) && (check.runId !== old.saveVerification?.runId || check.status !== old.saveVerification?.status))
      log({...context, stage:'网盘核验', level:['confirmed','not_submitted'].includes(check.status) ? 'info' : 'warn', message:check.message || saveVerificationLabels[check.status]});
    if (old.validation?.status !== row.validation?.status && row.validation) log({ ...context, stage: '校验', level: ['failed','unavailable','incorrect_code','conflict'].includes(row.validation.status) ? 'error' : ['missing_code','unsupported','unconfirmed','login_required'].includes(row.validation.status) ? 'warn' : 'info', message: row.validation.message || labels[row.validation.status] || row.validation.status });
    if (old.status !== row.status || old.error !== row.error) log({ ...context,
      stage: row.status === 'local_saved' ? '本地记录' : ['pending_validation', 'validating'].includes(row.status) || old.status === 'validating' ? '校验' : row.status === 'pending_confirmation' ? '确认' : '保存',
      level: row.status === 'failed' ? 'error' : ['needs_attention', 'pending_confirmation'].includes(row.status) || row.error ? 'warn' : 'info', message: `${labels[row.status] || row.status}${row.error ? '：' + row.error : ''}` });
    if (row.fileWrites) {
      for (const [kind, entry] of Object.entries(row.fileWrites)) if (old.fileWrites?.[kind]?.status !== entry.status || old.fileWrites?.[kind]?.error !== entry.error) {
        log({ ...context, stage: '文本记录', level: ['unknown', 'needs_permission'].includes(entry.status) ? 'warn' : 'info',
          message: `${fileNames[kind]}：${fileLabels[entry.status] || entry.status}${entry.error ? '；' + entry.error : ''}` });
      }
    } else if (old.fileStatus !== row.fileStatus) log({ ...context, stage: '文本记录', level: ['unknown', 'needs_permission'].includes(row.fileStatus) ? 'warn' : 'info', message: labels[row.fileStatus] || row.fileStatus });
    if (['url', 'pwd', 'mode'].some((key) => old[key] !== row[key])) log({ ...context, stage: '自动保存', message: '链接信息已更新' });
  }
  const oldGroups = new Map((before.groups || []).map((group) => [group.id, group]));
  for (const group of next.groups || []) {
    const old = oldGroups.get(group.id);
    if (old && ['name', 'archivePwd', 'dirPath'].some((key) => old[key] !== group[key])) log({ stage: '自动保存', pageId: group.pageIds[0], message: '网页共用信息已更新' });
    oldGroups.delete(group.id);
  }
  for (const group of oldGroups.values()) log({ stage: '删除组', pageId: group.pageIds[0], message: '已移除网页组及独占本机记录；网盘、文本和其他来源保持不变' });
}

// 按当前清单定位组和链接；删除的来源保留短身份，复制日志也不带完整链接或密码。
export function formatLog(entry, batch) {
  const row = batch?.resources?.find((item) => item.id === entry.resourceId);
  const groupIndex = batch?.groups?.findIndex((group) => group.pageIds.includes(entry.pageId) || row?.sources?.some((source) => group.pageIds.includes(source.pageId))) ?? -1;
  const group = batch?.groups?.[groupIndex], rows = group ? batch.resources.filter((item) => item.sources.some((source) => group.pageIds.includes(source.pageId))) : [];
  const location = group ? `组 ${groupIndex + 1}${row ? ' / 链接 ' + (rows.findIndex((item) => item.id === row.id) + 1) : ''}` : entry.pageId ? '来源 ' + entry.pageId.slice(0, 8) : '';
  return `[${new Date(entry.at).toLocaleTimeString()}] [${({ info: '信息', warn: '警告', error: '错误' })[entry.level]}] [${entry.stage}] ${location ? location + ' · ' : ''}${entry.message}`;
}

// 整批格式化只建立一次来源索引；索引限本次调用，编辑或删除组后不会使用旧位置。
export function formatLogs(entries, batch) {
  const groups = batch?.groups || [], resources = batch?.resources || [];
  const pageGroups = new Map(); // 网页到所有所属组，保留组顺序及重复资源的跨组关系。
  const positions = groups.map(() => new Map()), counts = groups.map(() => 0); // 每组首个资源编号及实际资源数量。
  groups.forEach((group, index) => {
    for (const pageId of new Set(group.pageIds)) {
      if (!pageGroups.has(pageId)) pageGroups.set(pageId, []);
      pageGroups.get(pageId).push(index);
    }
  });
  const rowGroups = new Map(); // 相同资源 ID 只保留第一条，与原 find 行为一致。
  for (const row of resources) {
    const memberships = new Set(); // 同一资源多次引用同组时只增加一次链接编号。
    for (const source of row.sources || []) for (const index of pageGroups.get(source.pageId) || []) memberships.add(index);
    for (const index of memberships) {
      counts[index]++;
      if (!positions[index].has(row.id)) positions[index].set(row.id, counts[index]);
    }
    if (!rowGroups.has(row.id)) rowGroups.set(row.id, memberships.size ? Math.min(...memberships) : -1);
  }
  return entries.map((entry) => {
    const hasRow = rowGroups.has(entry.resourceId), rowIndex = rowGroups.get(entry.resourceId) ?? -1;
    const pageIndex = pageGroups.get(entry.pageId)?.[0] ?? -1;
    const index = rowIndex < 0 ? pageIndex : pageIndex < 0 ? rowIndex : Math.min(rowIndex, pageIndex);
    const location = index >= 0 ? `组 ${index + 1}${hasRow ? ' / 链接 ' + (positions[index].get(entry.resourceId) || 0) : ''}` : entry.pageId ? '来源 ' + entry.pageId.slice(0, 8) : '';
    return `[${new Date(entry.at).toLocaleTimeString()}] [${({ info: '信息', warn: '警告', error: '错误' })[entry.level]}] [${entry.stage}] ${location ? location + ' · ' : ''}${entry.message}`;
  });
}
