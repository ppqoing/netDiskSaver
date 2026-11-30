import '../lib/parser.js';

export const fileNames = { mapping: '映射文件', other: '第三方文件' }; // 各入口共用的中文名称。
export const fileLabels = { none: '未写入', pending: '待写入', writing: '写入中', written: '已保存', needs_permission: '待选择/授权', unknown: '结果待核对' };
export const fileReady = (row) => ['local_saved', 'cloud_saved'].includes(row.status); // 未确认的云端任务不能导出为成功记录。
export const requiredFileKinds = (row) => row.mode === 'local' || row.status === 'local_saved' || row.alsoWriteThirdParty ? ['mapping', 'other'] : ['mapping']; // 仅本地链接经手动确认另存云端后，仍补全原有双文件记录。
// 未完成项只有经整批按钮明确要求过的映射才可单条补写；自动追加不使用这个入口。
export const retryFileKinds = row => fileReady(row) ? requiredFileKinds(row) : row.fileWrites?.mapping?.linkKey ? ['mapping'] : [];
// 尚可编辑的分享用实际地址和提取码绑定回执；改备注保留旧整行，换链接不能冒用旧记录。
export const fileLinkKey = row => JSON.stringify([row.url,row.pwd || '']);

// 链接旁的标记只看实际所需文件的回执；部分写入和仅在插件内入库都不能冒充全部落盘。
export function localWriteMark(row) {
  const kinds = requiredFileKinds(row), done = kinds.filter(kind => row.fileWrites?.[kind]?.status === 'written').length;
  return !done ? 'pending' : done === kinds.length ? 'written' : 'partial';
}

// 保留汇总字段供旧的忙碌保护、删组和日志使用，任一文件在途时都不能改写资源参数。
export function syncFileStatus(row) {
  const states = requiredFileKinds(row).map(kind => row.fileWrites[kind]?.status || 'none');
  row.fileStatus = ['writing', 'unknown', 'needs_permission', 'pending'].find(state => states.includes(state)) ||
    (states.every(state => state === 'written') ? 'written' : 'none');
  return row.fileStatus;
}

// 旧版只有一个文件状态，只把它归给旧规则实际负责的文件，另一目标保持待补写。
export function normalizeFileWrites(row) {
  const pending = fileReady(row) ? 'pending' : 'none';
  const binding = row.fileWrites?.mapping?.linkKey;
  if (binding && binding !== fileLinkKey(row)) { delete row.fileWrites; row.fileStatus = 'none'; }
  if (!row.fileWrites) {
    const oldKind = row.platform === 'magnet' || (row.platform === 'pikpak' && row.mode === 'local') ? 'other' : 'mapping';
    const oldState = row.fileStatus && row.fileStatus !== 'none' ? row.fileStatus : pending;
    row.fileWrites = Object.fromEntries(requiredFileKinds(row).map(kind => [kind, { status: kind === oldKind ? oldState : pending }]));
  }
  for (const kind of requiredFileKinds(row)) {
    row.fileWrites[kind] ||= { status: pending };
    if (fileReady(row) && row.fileWrites[kind].status === 'none') row.fileWrites[kind].status = 'pending';
  }
  syncFileStatus(row); return row.fileWrites;
}

// 后台/宿主重建时只标记在途目标，不覆盖另一文件的成功回执或稳定文本。
export function recoverFileWrites(row) {
  normalizeFileWrites(row);
  for (const entry of Object.values(row.fileWrites)) if (entry.status === 'writing') {
    entry.status = 'unknown'; entry.error = '写入中断，请保持原文件选择并手动重试核对';
  }
  syncFileStatus(row);
}

// 两种文件保留原有行格式；第三方没有提取码字段，因此将各网盘的提取码带入 URL。
export function recordLine(row, kind = 'mapping') {
  const clean = value => String(value || '').replace(/[\r\n|]/g, ' ');
  let url = row.url;
  if (kind === 'other') {
    const parsed = row.platform !== 'other' && NSParser.parseLink(row.url);
    if (parsed) url = NSParser.canonicalUrl(parsed, row.pwd) + (parsed.platform === 'pikpak' && row.pwd ? '?pwd=' + encodeURIComponent(row.pwd) : '');
  }
  const fields = [row.recordedAt || NSParser.nowStr(), row.name, url];
  if (kind === 'mapping') fields.push('提取码:' + (row.pwd || '-'));
  fields.push('密码:' + (row.archivePwd || '-'), '页面:' + ((row.sources || []).map(source => source.url).join(', ') || '-'));
  return fields.map((value,index) => index === 2 ? String(value).replace(/[\r\n]/g,' ') : clean(value)).join(' | ') + '\n';
}
