import '../lib/parser.js';
import { matchResourceName } from '../workbench/resource-config.js';
import { byteString } from '../lib/share-inventory.js';
import { fileReady, normalizeFileWrites, recoverFileWrites } from './file-records.js';

export const CLOUD_PLATFORMS = new Set(['baidu', 'quark', 'pikpak', 'xunlei']); // 真正有转存适配器的平台。
export const FINISHED = new Set(['cloud_saved', 'local_saved', 'skipped']); // 不应被默认规则重新提交的终态。
export const hasSubmitted = (row) => !!(row.cloudSubmissionUncertain || row.previousCloudSave?.submitted) || (row.chunks || []).some((chunk) => chunk.operationId || chunk.receipt || chunk.status === 'confirmed'); // 手动重存也保留历史提交与实际目标，不因编辑清空。
export const unknownSize = () => ({ bytes: '0', status: 'unknown', unknownCount: 1, reason: '尚未获取完整大小' });
// 不同资源的最小间隔；旧批次没有设置时也使用 5 秒，0 表示用户主动关闭延迟。
export const resourceDelay = (seconds) => seconds == null || !Number.isFinite(Number(seconds)) ? 5 : Math.min(300, Math.max(0, Number(seconds)));
export const resourceBusy = (row) => ['saving', 'pending_confirmation', 'validating'].includes(row.status) ||
  row.validation?.status === 'checking' || row.saveVerification?.status === 'checking' || row.fileStatus === 'writing'; // 在途参数/文件快照不可编辑。
export const resourceProtected = (row) => ['cloud_saved', 'local_saved'].includes(row.status) || hasSubmitted(row); // 已保存或提交项保留追踪，不允许重建参数。
// 迅雷默认仅本地；关闭该开关后新项使用云端，单条显式选择仍优先。
export const defaultMode = (platform, settings) => !CLOUD_PLATFORMS.has(platform) ||
  (platform==='xunlei' && settings.xunleiLocal!==false) || (platform==='pikpak' && settings.pikpakLocal) ? 'local' : 'cloud';

// 把 Base32 的 v1 infohash 还原为十六进制；磁力参数顺序与显示名称不参与身份。
export function resourceKey(url) {
  if (/^magnet:\?/i.test(url)) {
    const hashes = new URL(url).searchParams.getAll('xt').map((value) => {
      const hash = value.replace(/^urn:btih:/i, ''); // 只转换 v1 的 32 位 Base32。
      if (/^urn:btih:/i.test(value) && /^[A-Z2-7]{32}$/i.test(hash)) {
        let buffer = 0, bits = 0, hex = ''; // 每次最多保留不足 8 位的余量。
        for (const char of hash.toUpperCase()) {
          buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
          bits += 5;
          if (bits >= 8) { bits -= 8; hex += ((buffer >> bits) & 255).toString(16).padStart(2, '0'); }
          buffer &= (1 << bits) - 1;
        }
        return 'urn:btih:' + hex;
      }
      return value.toLowerCase();
    }).filter((hash) => /^urn:(btih:[a-f0-9]{40}|btmh:[a-f0-9]+)$/.test(hash));
    if (!hashes.length) throw new Error('磁力链接缺少有效哈希');
    return 'magnet:' + [...new Set(hashes)].sort().join(',');
  }
  const parsed = NSParser.parseLink(url); // 所有网盘共用已有规范化规则。
  if (!parsed) throw new Error('链接不属于支持的网盘');
  return NSParser.canonicalUrl(parsed, '');
}

// 目录片段禁止路径穿越与控制字符，资源名只影响目标子目录。
export function cleanName(value) {
  return NSParser.sanitizeDirName(String(value || '').replace(/\.{2,}/g, '').replace(/[\x00-\x1f]/g, '')).trim().slice(0, 100) || '未命名资源';
}

// 手填内容只按自身地址识别平台，嵌套网址、未知协议及普通口令均原样作为本地记录。
export function manualReference(value) {
  const url = String(value ?? '').trim();
  if (!url) throw new Error('请填写链接或资源内容');
  if (/^magnet:\?/i.test(url)) {
    try { return {url,key:resourceKey(url),platform:'magnet'}; } catch { /* 不完整磁力也可手工记录 */ }
  }
  const parsed = NSParser.parseExplicit(url);
  if (parsed) return {parsed,url:NSParser.canonicalUrl(parsed,parsed.pwd),key:NSParser.canonicalUrl(parsed,''),platform:parsed.platform};
  return {url,key:'other:' + url,platform:'other'};
}

// 网盘路径统一为正斜杠层级；允许用户粘贴 Windows 风格路径，各级仍执行名称清理。
export function normalizeDirectoryPath(value) {
  return '/' + String(value || '').replace(/\\/g, '/').split('/').map(part => part.trim()).filter(Boolean).map(cleanName).join('/');
}

// 以本地日历生成日期；保存前可预览，首次写入时才冻结，避免跨 UTC 日期错位。
const localDay = when => [when.getFullYear(),String(when.getMonth()+1).padStart(2,'0'),String(when.getDate()).padStart(2,'0')].join('-');
export function namedPath(prefix,date,name) {
  return normalizeDirectoryPath(prefix || '/网盘快存').replace(/\/$/,'') + '/' + date + '/' + cleanName(name);
}
export function groupPreview(batch,group,when = new Date()) {
  return group.generatedPath && group.generatedPath === group.dirPath
    ? namedPath(group.savedPrefix || batch.settings?.rootPath,group.savedDate || localDay(when),group.name) : group.dirPath;
}
// 仅新批次使用无编号目录；旧记录和分段回执原样保留。
export function resourcePath(batch, row) {
  const group = batch.groups?.find((item) => item.id === row.groupId); // 新资源继承网页目录，不再各建一份。
  if (group) return group.dirPath;
  if (batch.settings.nameFolders) return namedPath(batch.settings.rootPath,batch.settings.date,row.name);
  const root = '/' + String(batch.settings.rootPath || '/网盘快存').split('/').filter(Boolean).map(cleanName).join('/');
  return root + '/' + batch.settings.date + '/' + cleanName(row.name) + '_' + row.id.slice(0, 8);
}

// 首次保存以所属组的最新目录为准；已经提交或完成的任务保留原路径，不能在恢复时搬动分段。
export function targetPath(batch, row, when = new Date()) {
  if (batch.mode === 'groupSave' && ['running','waiting'].includes(batch.status) && batch.groupSave?.manualId &&
      batch.groupSave.manualId === row.manualAttemptId && row.dirPath) return row.dirPath; // 人工确认的实际目录贯穿本次转存，切换处理方式也不回落到其他目录。
  const group = batch.groups?.find(item => item.id === row.groupId); // 跨组重复链接仍遵循首次来源，不额外复制。
  return group && !resourceProtected(row) ? normalizeDirectoryPath(groupPreview(batch,group,when)) : row.dirPath || resourcePath(batch, row);
}
// 首次实际保存由同一笔批次写入固定组日期；已提交的项绝不改动其真实目标。
export function lockTargetPath(batch,row,when = new Date()) {
  const path = targetPath(batch,row,when), group = batch.groups?.find(g=>g.id === row.groupId);
  if (group?.generatedPath === group?.dirPath && group?.generatedPath && !resourceProtected(row) && !group.savedDate) {
    group.savedDate = localDay(when); group.savedPrefix = batch.settings.rootPath;
    group.generatedPath = group.dirPath = path; group.version++;
  }
  return row.dirPath = path;
}

// 同一网页的片段/重复标签合并；不同 URL 即使标题相同也保持独立。
export function pageKey(url) {
  try { const value = new URL(url); value.hash = ''; return value.href; } catch { return url; }
}

// 兼容旧批次只补关系，不改历史名称、目录或转存回执；首次写入时持久化新结构。
export function normalizeBatch(batch) {
  if (!batch?.settings || !Array.isArray(batch.pages) || !Array.isArray(batch.resources)) return batch;
  const next = structuredClone(batch); // 读取和迁移不得改写调用方快照。
  next.settings.xunleiLocal ??= true;
  next.groups ||= [];
  const groupsByUrl = new Map(); // 一次建索引，避免每页都遍历全部已有组。
  const pageIdsByGroup = new Map(); // 集合判重使同一网页的大量重复标签也保持线性。
  for (const group of next.groups) {
    if (!groupsByUrl.has(group.url)) groupsByUrl.set(group.url, group);
    pageIdsByGroup.set(group, new Set(group.pageIds));
  }
  let previousByUrl; // 仅旧批次缺组时才索引历史首条资源，正常扫描不做这项工作。
  for (const page of next.pages.filter((item) => /^https?:\/\//i.test(item.url))) {
    if (page.purchase?.state === 'done' && page.scanIssue === 'purchase_extract_failed') page.error = purchaseExtractionError(page.error);
    const key = pageKey(page.url);
    let group = groupsByUrl.get(key);
    if (!group) {
      if (!previousByUrl) {
        previousByUrl = new Map();
        for (const row of next.resources) if (row.sources?.[0]) {
          const sourceKey = pageKey(row.sources[0].url); // 保留原有数组中的首次来源优先级。
          if (!previousByUrl.has(sourceKey)) previousByUrl.set(sourceKey, row);
        }
      }
      const previous = previousByUrl.get(key); // 旧批次以首条原有信息作为组默认值。
      group = { id: page.id, url: key, pageIds: [], version: 0, name: cleanName(previous?.name || page.title),
        archivePwd: previous?.archivePwd || '', removedKeys: [], edited: !!previous };
      group.dirPath = previous?.dirPath || resourcePath(next, group);
      if (!previous && next.settings.nameFolders) group.generatedPath = group.dirPath;
      next.groups.push(group);
      groupsByUrl.set(key, group);
      pageIdsByGroup.set(group, new Set());
    }
    const pageIds = pageIdsByGroup.get(group);
    if (!pageIds.has(page.id)) { group.pageIds.push(page.id); pageIds.add(page.id); }
  }
  const groupsByPage = new Map(); // 保留组数组中第一个匹配，兼容历史重复关联。
  next.groups.forEach((group, index) => {
    for (const pageId of group.pageIds) if (!groupsByPage.has(pageId)) groupsByPage.set(pageId, { group, index });
  });
  for (const row of next.resources) {
    if (!row.groupId) {
      let owner; // 多来源仍按组顺序取首次匹配，不改已有拥有者。
      for (const source of row.sources || []) {
        const candidate = groupsByPage.get(source.pageId);
        if (candidate && (!owner || candidate.index < owner.index)) owner = candidate;
      }
      row.groupId = owner?.group.id;
    }
    if (row.fileWrites || fileReady(row)) normalizeFileWrites(row);
  }
  next.schemaVersion = 2;
  return next;
}

// 兼容旧批次把购买计时器的提示写成提取错误；保留真正的正文解析/读取原因。
export function purchaseExtractionError(reason) {
  return !reason || /^(购买结果待确认|本组购买超时|购买结果不明)/.test(reason)
    ? '尚未取得原帖正文链接，请点“重新扫描此页”；不会再次购买' : reason;
}

// 网页共用字段原子修改；只作用于该网页拥有的任务，重复来源引用不产生第二次保存。
export function editGroup(batch, id, patch, expectedVersion, when = new Date()) {
  const next = normalizeBatch(batch), group = next.groups.find((item) => item.id === id);
  if (!group) throw new Error('来源网页不存在');
  if (group.version !== expectedVersion) throw new Error('网页信息已更新，请保留草稿并重新确认');
  if (Object.keys(patch).some((key) => !['name', 'archivePwd', 'dirPath'].includes(key))) throw new Error('不允许修改该共用字段');
  const rows = next.resources.filter((row) => row.groupId === id); // 仅首次来源拥有实际转存参数。
  if (rows.some(resourceBusy)) throw new Error('组内资源正在执行或文件写入，请等待结束');
  const values = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, String(value).slice(0, 4096)]));
  if ('name' in values) values.name = cleanName(values.name);
  if ('dirPath' in values) {
    values.dirPath = normalizeDirectoryPath(values.dirPath);
    if (rows.some((row) => resourceProtected(row) && row.dirPath !== values.dirPath)) throw new Error('组内已有保存或提交项，不能更改目标目录');
  }
  Object.assign(group, values); group.version++; group.edited = true;
  if ('dirPath' in values) delete group.generatedPath; // 仅旧接口的显式自定义目录。
  else if ('name' in values && next.settings.nameFolders) {
    group.generatedPath = group.dirPath = namedPath(group.savedPrefix || next.settings.rootPath,group.savedDate || localDay(when),group.name);
  }
  for (const row of rows) {
    if ('name' in values && group.generatedPath && !resourceProtected(row)) row.dirPath = group.dirPath;
    Object.assign(row, values); row.version++;
  }
  return next;
}

// 建立来源窗口快照，内部页面也保留跳过原因，便于总页数核对。
export function createBatch({ id = crypto.randomUUID(), windowId, tabs, settings = {}, names = [], createdAt = new Date().toISOString() }) {
  if (!Number.isInteger(windowId)) throw new Error('请选择有效的来源窗口');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(settings.date || '') ? settings.date : localDay(new Date(createdAt));
  const batch = normalizeBatch({ id, schemaVersion: 2, revision: 0, sourceWindowId: windowId, createdAt, status: 'draft', mode: 'scan', settings: {
    nameFolders:true,
    rootPath: settings.rootPath || '/网盘快存', date, concurrency: Math.min(4, Math.max(1, Math.floor(Number(settings.concurrency) || 2))),
    pikpakLocal: settings.pikpakLocal !== false, xunleiLocal: settings.xunleiLocal !== false, restoreDiscarded: settings.restoreDiscarded === undefined ? true : !!settings.restoreDiscarded, delaySeconds: resourceDelay(settings.delaySeconds),
  }, pages: tabs.map((tab) => ({ id: crypto.randomUUID(), tabId: tab.id, windowId, url: tab.pendingUrl || tab.url || '',
    title: tab.title || tab.url || '', originallyDiscarded: !!tab.discarded, originalAutoDiscardable: tab.autoDiscardable !== false,
    status: /^https?:\/\//i.test(tab.pendingUrl || tab.url || '') ? 'queued' : 'skipped',
    error: /^https?:\/\//i.test(tab.pendingUrl || tab.url || '') ? '' : '此页面不支持内容扫描', attempts: 0,
  })), resources: [] });
  if (names.length) for (const group of batch.groups) {
    const match = matchResourceName(group.name,names);
    if (match) { group.name = match; group.generatedPath = group.dirPath = namedPath(batch.settings.rootPath,date,match); }
  }
  return batch;
}

// 合并同一分享并保留所有来源；密码冲突不能偷偷采用最后一页的值。
export function addExtraction(batch, pageId, extraction, names = []) {
  return mergeExtraction(normalizeBatch(batch), pageId, extraction,names);
}

// 仅供存储原子变换使用：调用方已取得独立且归一化的副本，避免再次复制整个批次。
export function mergeExtraction(next, pageId, extraction, names = [], manual = false) {
  const page = next.pages.find((item) => item.id === pageId);
  if (!page || extraction.url !== page.url) throw new Error('来源页面已改变，拒绝旧提取结果');
  const group = next.groups.find((item) => item.pageIds.includes(pageId));
  if (!group.edited) {
    const owned = next.resources.filter((row) => row.groupId === group.id); // 共用自动信息也必须同步既有任务。
    const match = matchResourceName(page.title,names) || matchResourceName(extraction.title,names);
    if (!manual && (!owned.length || match && !owned.some(r => resourceBusy(r) || resourceProtected(r)))) {
      group.name = cleanName(match || extraction.title || page.title); group.dirPath = resourcePath(next, group);
      if (next.settings.nameFolders) group.generatedPath = group.dirPath;
      for (const row of owned) if (row.name !== group.name || row.dirPath !== group.dirPath) { row.name=group.name; row.dirPath=group.dirPath; row.version++; }
    }
    if (extraction.archivePwd && extraction.archivePwd !== group.archivePwd && !owned.some(resourceBusy)) {
      group.archivePwd = extraction.archivePwd; group.version++;
      for (const row of owned) { row.archivePwd = group.archivePwd; row.version++; } // 在途文件/任务存在时整个组保留原快照。
    }
  }
  page.status = extraction.purchaseRequired ? 'needs_attention' : 'done';
  page.purchaseRequired = !!extraction.purchaseRequired;
  page.error = extraction.purchaseRequired ? '待购买：请打开原帖完成后重扫' : '';
  const links = [...(extraction.links || []), ...(extraction.magnets || []).map((url) => ({ url, platform: 'magnet', pwd: '' }))];
  for (const link of links) {
    let key; // 无效条目不应破坏整页其他有效链接。
    let ref;
    try { ref = manualReference(link.url); if (!manual && ref.platform === 'other') continue; key = ref.key; } catch { continue; }
    if (group.removedKeys.includes(key)) continue; // 用户手动移除的链接不能被重扫重新加入。
    const parsed = ref.parsed;
    const pwd = String(link.pwd || parsed?.pwd || '').trim();
    const source = { pageId, tabId: page.tabId, url: page.url, title: extraction.title || page.title }; // 可快捷跳回原帖。
    let row = next.resources.find((item) => item.key === key);
    if (row) {
      if (!row.sources.some((item) => item.pageId === pageId)) { row.sources.push(source); row.version++; group.version++; }
      if (pwd && !row.passwordCandidates.includes(pwd)) row.passwordCandidates.push(pwd);
      if (row.passwordCandidates.length > 1 && !FINISHED.has(row.status) && row.status !== 'saving' && row.status !== 'pending_confirmation') {
        row.status = 'needs_attention'; row.error = '多个来源的提取码冲突，请手动编辑确认';
      } else if (!row.pwd && pwd && !row.modeExplicit && !FINISHED.has(row.status) && row.fileStatus !== 'writing') {
        row.pwd = pwd; if (row.fileWrites?.mapping?.linkKey) normalizeFileWrites(row);
      }
      continue;
    }
    const platform = ref.platform; // 未知格式不会冒充磁力。
    row = { id: crypto.randomUUID(), version: 0, key, platform, groupId: group.id, sources: [source], name: group.name,
      url: parsed ? NSParser.canonicalUrl(parsed, pwd) : link.url, pwd, archivePwd: group.archivePwd,
      passwordCandidates: pwd ? [pwd] : [], mode: defaultMode(platform, next.settings),
      modeExplicit: false, resourceName: '', size: unknownSize(), status: 'pending_validation', chunks: [], fileStatus: 'none', error: '', retrySafe: true,
    };
    if (row.mode === 'skip') row.status = 'skipped';
    row.dirPath = resourcePath(next, row);
    next.resources.push(row); group.version++;
  }
  return next;
}

// 版本化编辑：已发出的请求参数不可变，用户修改不能覆盖后台的新进度。
export function editResource(batch, id, patch, expectedVersion) {
  let next = normalizeBatch(batch);
  let row = next.resources.find((item) => item.id === id);
  if (!row) throw new Error('资源不存在');
  if (row.version !== expectedVersion) throw new Error('资源已更新，请保留草稿并重新确认');
  if (resourceBusy(row)) throw new Error('资源正在执行、文件写入或等待保存确认，暂不能编辑');
  const allowed = ['name', 'url', 'pwd', 'archivePwd', 'mode', 'dirPath']; // 只允许业务字段，不接受伪造状态与回执。
  if (Object.keys(patch).some((key) => !allowed.includes(key))) throw new Error('不允许修改该字段');
  const finished = FINISHED.has(row.status) && row.status !== 'skipped';
  if (finished && Object.keys(patch).some((key) => !['name', 'archivePwd'].includes(key))) throw new Error('完成项仅支持编辑名称备注和解压密码');
  const submitted = hasSubmitted(row);
  if (submitted && Object.keys(patch).some((key) => !['name', 'archivePwd'].includes(key))) throw new Error('已有提交分段，仅可修改名称备注和解压密码，不能重置转存参数');
  const shared = Object.fromEntries(Object.entries(patch).filter(([key]) => ['name', 'archivePwd', 'dirPath'].includes(key))); // 兼容旧控制台请求，共用字段不能只改一行。
  if (Object.keys(shared).length && row.groupId) {
    const group = next.groups.find((item) => item.id === row.groupId);
    next = editGroup(next, group.id, shared, group.version); row = next.resources.find((item) => item.id === id);
  }
  const previousKey = row.key; // 更换链接后，原识别值不应在重扫时复活。
  Object.assign(row, Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, key === 'url' ? String(value).trim() : String(value).slice(0,4096)])));
  row.name = cleanName(row.name);
  const ref = manualReference(row.url);
  row.key = ref.key;
  if (next.resources.some((item) => item.id !== id && item.key === row.key)) throw new Error('该分享已在批次中');
  const parsed = ref.parsed;
  row.platform = ref.platform;
  if ('url' in patch && !('mode' in patch) && !CLOUD_PLATFORMS.has(row.platform) && row.mode === 'cloud') row.mode = 'local';
  if (parsed) {
    if ('url' in patch && !('pwd' in patch)) row.pwd = parsed.pwd || '';
    row.url = NSParser.canonicalUrl(parsed, row.pwd); // 清空密码必须连同分享 URL 中的旧值一起清除。
  }
  if (!['cloud', 'local', 'skip'].includes(row.mode) || (row.mode === 'cloud' && !CLOUD_PLATFORMS.has(row.platform))) throw new Error('此链接不支持保存到网盘');
  if ('mode' in patch) row.modeExplicit = true;
  if ('pwd' in patch || 'url' in patch) {
    row.passwordCandidates = row.pwd ? [row.pwd] : [];
    row.expectedEntries = []; row.inspectionKey = ''; row.size = unknownSize(); row.inspection = null; row.validation = null; row.resourceName = ''; // 链接或提取码变化使旧名称失效。
  }
  if ('url' in patch || 'pwd' in patch || 'mode' in patch) {
    row.saveVerification = null; // 仅真实核验输入变化时清除旧云端证据。
    row.cloudSubmissionUncertain = false; // 用户明确改了真实输入后，旧的未知提交不再绑定新链接。
  }
  if (previousKey !== row.key) for (const group of next.groups.filter((item) => row.sources.some((source) => item.pageIds.includes(source.pageId)))) {
    if (!group.removedKeys.includes(previousKey)) group.removedKeys.push(previousKey);
    group.removedKeys = group.removedKeys.filter((key) => key !== row.key); group.version++;
  }
  if (!finished && !submitted) {
    row.status = row.mode === 'skip' ? 'skipped' : 'pending_validation';
    row.error = ''; row.chunks = []; row.retrySafe = true;
    row.dirPath = 'dirPath' in patch ? normalizeDirectoryPath(row.dirPath) : row.dirPath || resourcePath(next, row);
    if (row.passwordCandidates.length > 1 && row.mode !== 'skip') {
      row.status = 'needs_attention'; row.error = '多个来源的提取码冲突，请手动编辑确认';
    }
  }
  if (row.fileWrites?.mapping?.linkKey) normalizeFileWrites(row); // 未完成项修改链接后，界面立即失效旧记录标记。
  row.version += 1;
  return next;
}

// 汇总保留完整/部分/未知的区别，不在报告中用 0 冒充未知。
export function summarize(batch) {
  const sum = (rows) => {
    let bytes = 0n, unknownCount = 0, known = 0;
    for (const row of rows) {
      const value = byteString(row.size?.bytes);
      if (value !== null) bytes += BigInt(value);
      if (row.size?.status !== 'complete') unknownCount += 1;
      if (row.size?.status !== 'unknown') known += 1;
    }
    return { bytes: bytes.toString(), unknownCount, status: unknownCount ? (known ? 'partial' : 'unknown') : 'complete', reason: unknownCount ? '仍有资源大小未知或未完整读取' : '' };
  };
  const rows = batch.resources;
  return { pages: { total: batch.pages.length, done: batch.pages.filter((p) => ['done', 'skipped'].includes(p.status)).length,
    failed: batch.pages.filter((p) => p.status === 'failed').length, needsAction: batch.pages.filter((p) => p.status === 'needs_attention').length },
    resources: { total: rows.length, waiting: rows.filter((r) => ['pending_validation', 'validating', 'ready', 'saving'].includes(r.status)).length,
      succeeded: rows.filter((r) => ['cloud_saved', 'local_saved'].includes(r.status)).length, failed: rows.filter((r) => r.status === 'failed').length,
      needsAction: rows.filter((r) => ['needs_attention', 'pending_confirmation'].includes(r.status)).length, unknownSize: rows.filter((r) => r.size.status !== 'complete').length },
    size: { all: sum(rows), selected: sum(rows.filter((r) => r.mode !== 'skip' && !FINISHED.has(r.status))),
      cloudSaved: sum(rows.filter((r) => r.status === 'cloud_saved')), localSaved: sum(rows.filter((r) => r.status === 'local_saved')) } };
}

// 重建服务工作线程时只恢复安全读取；未决外部写入必须先确认。
export function recoverBatch(batch, { browserRestart = false } = {}) {
  const next = structuredClone(batch);
  // 在途任务已随旧后台消失，立即落实手动暂停/停止，不让按钮一直锁在过渡状态。
  if (next.status === 'stopping') next.status = 'stopped';
  else if (next.status === 'pausing' || browserRestart && ['running', 'waiting', 'scanning'].includes(next.status)) next.status = 'paused';
  for (const page of next.pages) if (page.status === 'loading') { page.status = 'queued'; page.token = ''; }
  for (const page of next.pages) if (page.status === 'purchasing' || ['preparing', 'submitted'].includes(page.purchase?.state)) {
    // 已确认成功只补读正文；失败回报保留，不把明确结果变成未知或重新购买。
    if (page.purchase?.state === 'done') { page.status = 'queued'; page.token = ''; continue; }
    page.purchase ||= {}; // 兼容旧批次只有 purchasing 状态而没有购买快照。
    if (page.purchase.state !== 'failed') page.purchase.state = 'unknown';
    page.status = 'needs_attention';
    page.error = page.purchase.state === 'failed' ? page.error || '购买失败，请核对原帖及购买记录'
      : '购买执行中断，请核对原帖及购买记录；不会重复购买';
  }
  for (const row of next.resources) {
    if (row.status === 'saving') {
      row.status = row.mode === 'local' ? 'pending_validation' : 'pending_confirmation';
      row.retrySafe = row.mode === 'local'; row.error = row.mode === 'local' ? '' : '执行中断，请先查询远端结果';
      if (row.mode === 'cloud') row.cloudSubmissionUncertain = true;
    }
    if (row.status === 'validating') row.status = 'pending_validation';
    if (row.validation?.status === 'checking') row.validation.status = 'queued';
    if (row.saveVerification?.status === 'checking') {
      row.saveVerification.status = 'unconfirmed';
      row.saveVerification.message = '核验被中断，请重新点击校验网盘保存结果';
    }
    if (row.status === 'pending_confirmation' && !(row.chunks || []).length) {
      row.status = 'needs_attention'; row.retrySafe = false; row.nextCheckAt = 0; row.cloudSubmissionUncertain = true;
      row.error ||= '保存请求结果未知且没有回执，请人工核对目标目录；不会再次提交';
    }
    if (row.fileWrites || row.fileStatus === 'writing') recoverFileWrites(row);
  }
  next.fileLease = null;
  return next;
}
