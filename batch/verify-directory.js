import { byteString } from '../lib/share-inventory.js';
import { pathParts, validPart } from '../lib/directory-list.js';

// 仅保留真实分享项目的标识、名称、类型和大小，不复制密码、令牌或自定义网页标题。
export function snapshotExpectedEntries(inspection) {
  if (!inspection?.ok || !inspection.inventoryComplete || !Array.isArray(inspection.entries)) return [];
  const ids = new Set(), names = new Set(), entries = [];
  for (const item of inspection.entries) {
    const id = String(item.id ?? '');
    if (!id || ids.has(id) || !validPart(item.name) || names.has(item.name) || !['folder','file'].includes(item.kind)) return [];
    const entry = {id,name:item.name,kind:item.kind,bytes:byteString(item.bytes)};
    if (item.kind === 'folder') {
      entry.members = (item.members || []).filter(m => Array.isArray(m.parts) && m.parts.length && m.parts.every(validPart))
        .map(m => ({parts:[...m.parts],bytes:byteString(m.bytes)}));
      entry.membersComplete = item.membersComplete === true && entry.members.length === item.members?.length;
    }
    entries.push(entry); ids.add(id); names.add(item.name);
  }
  return entries;
}

// 百度同步转存会返回目标名（可能带重名后缀）。只认本批次同一路径、同一原项目的实际名称。
function receiptNames(row, dir) {
  const names = new Map(), prefix = dir === '/' ? '/' : dir + '/';
  for (const {receipt,entryIds} of row.chunks || []) {
    const path = receipt?.syncEvidence?.targetPaths?.[0];
    if (receipt?.platform !== 'baidu' || receipt.destination?.path !== dir || receipt.syncEvidence?.version !== 1 ||
        receipt.syncEvidence.count !== 1 || receipt.syncEvidence.targetPaths.length !== 1 ||
        entryIds?.length !== 1 || String(entryIds[0]) !== String(receipt.expectedIds?.[0]) ||
        typeof path !== 'string' || !path.startsWith(prefix) || !validPart(path.slice(prefix.length))) continue;
    names.set(String(entryIds[0]),path.slice(prefix.length));
  }
  return names;
}

// 准确列完目录后才返回缺失。文件必须同名、同类型，已知字节数须一致；文件夹必须核对内部文件。
export async function verifySavedDirectory(provider, parsed, row, dirPath, {signal} = {}) {
  const confirmedIds = [], result = (status,message,extra) => ({status,message,confirmedIds,...extra});
  if (!provider?.listSavedDirectory) return result('unsupported','此平台没有可用的个人目录查询接口。');
  try {
    const dir = '/' + pathParts(dirPath).join('/'), options = {signal}, cache = new Map();
    if (row.inspectionKey) options.inspectionKey = row.inspectionKey;
    // 同一链接内的兄弟文件共享一次目录读取；下一轮核验不会沿用旧文件清单。
    const read = async path => {
      signal?.throwIfAborted();
      if (!cache.has(path)) {
        const list = await provider.listSavedDirectory(path, options);
        if (list !== null && !Array.isArray(list)) throw new Error('未取得完整目录清单');
        const names = new Map();
        for (const item of list || []) names.set(item.name,names.has(item.name) ? null : item);
        cache.set(path, names);
      }
      return cache.get(path);
    };
    if (!(await read(dir)).size) return result('not_found','目标目录为空或不存在：' + dir);
    const historic = receiptNames(row,dir), ids = [...new Set((row.chunks || []).flatMap(c => c.entryIds || c.receipt?.expectedIds || []).map(String))];
    let entries = snapshotExpectedEntries({ok:true,inventoryComplete:true,entries:row.expectedEntries}), refreshed = false;
    if (!entries.length) {
      if (ids.length && ids.every(id => historic.has(id))) entries = ids.map(id => ({id,name:historic.get(id),kind:'receipt'}));
      else {
        const info = await provider.inspectShare?.(parsed,{signal});
        entries = snapshotExpectedEntries(info); refreshed = true;
        if (info?.inspectionKey && info.inspectionKey !== options.inspectionKey) {
          if (options.inspectionKey) throw new Error('分享与目标目录的网盘账号不一致');
          options.inspectionKey = info.inspectionKey; cache.clear();
        }
      }
    }
    if (ids.length) {
      const byId = new Map(entries.map(e => [e.id,e]));
      entries = ids.map(id => byId.get(id));
    }
    if (!entries.length || entries.some(e => !e)) return result('unconfirmed','无法取得原链接的完整文件名清单，不能按网页标题猜测。');
    let unknown = false, someFiles = false;
    const roots = await read(dir), used = new Set();
    // 未知大小与零字节不同；已知大小但目标不提供大小时不报成功。
    function compare(file, bytes) {
      if (file === null || (file?.kind === 'file' && bytes != null && file.bytes == null)) { unknown = true; return false; }
      return file?.kind === 'file' && (bytes == null || file.bytes === bytes);
    }
    for (const entry of entries) {
      const name = historic.get(entry.id) || entry.name, item = roots.get(name);
      if (used.has(name)) return result('unconfirmed','多个原项目映射到同一目标名，无法区分。');
      used.add(name);
      if (item === null) { unknown = true; continue; }
      if (!item) continue;
      if (entry.kind !== 'folder') {
        if (compare(item,entry.bytes)) confirmedIds.push(entry.id);
        else if (entry.kind === 'receipt' && item.kind === 'folder') unknown = true;
        continue;
      }
      if (item.kind !== 'folder') continue;
      if (!entry.members?.length) { if ((await read((dir === '/' ? '' : dir)+'/'+name)).size) unknown = true; continue; }
      let found = 0;
      for (const m of entry.members) {
        const parent = [dir === '/' ? '' : dir,name,...m.parts.slice(0,-1)].join('/');
        if (compare((await read(parent)).get(m.parts.at(-1)),m.bytes)) found++;
      }
      if (!entry.membersComplete) unknown = true;
      if (found && found === entry.members.length && entry.membersComplete) confirmedIds.push(entry.id);
      else if (found) someFiles = true;
    }
    const status = confirmedIds.length === entries.length ? 'confirmed' : (confirmedIds.length || someFiles) ? 'partial' : unknown ? 'unconfirmed' : 'not_found';
    const details = {confirmed:'已找到全部对应文件',partial:'只找到部分对应文件',unconfirmed:'目录或文件信息不足，无法完整核对',not_found:'没有找到名称、类型及已知大小相符的文件'};
    return result(status, details[status]+'（完整顶层项 '+confirmedIds.length+'/'+entries.length+'）：'+dir, refreshed ? {expectedEntries:entries} : {});
  } catch (error) {
    return result(confirmedIds.length ? 'partial' : 'unconfirmed','目录核对未完成：'+error.message);
  }
}
