// 统一大小语义：数字不安全、缺失或非法时返回未知，而不是零。
export function byteString(value) {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) return null;
  return typeof value === 'string' || typeof value === 'number'
    ? (/^\d+$/.test(String(value)) ? BigInt(value).toString() : null) : null;
}

// 供转存重新读取完整顶层清单；分页异常必须抛错，不能提交截断的数组。
export async function readAllPages(readPage, getId) {
  const items = []; // 合并后的真实条目，仅在内存保存平台临时令牌。
  const seenIds = new Set(); // 检测重复页或重复条目。
  const seenCursors = new Set(); // 服务端游标不能循环。
  let cursor = '';
  do {
    if (seenCursors.has(cursor) || seenCursors.size >= 1000) throw new Error('分享分页重复或达到查询上限');
    seenCursors.add(cursor);
    const page = await readPage(cursor); // 平台返回的统一分页结果。
    if (page.complete === false || !Array.isArray(page.items)) throw new Error('分享清单不完整，未提交转存');
    for (const item of page.items) {
      const id = String(getId(item) ?? ''); // 保留大整数字符串身份。
      if (!id || seenIds.has(id)) throw new Error('分享文件 ID 缺失或分页重复');
      seenIds.add(id);
      items.push(item);
      if (items.length > 100000) throw new Error('分享清单超过安全查询上限');
    }
    cursor = page.nextCursor == null ? '' : String(page.nextCursor);
  } while (cursor);
  return items;
}

// 所有网盘使用一致的结果语义；pending 永远不允许自动重放外部写入。
export function transferResult(status, receipt, message = '', confirmedCount = 0) {
  return { status, receipt, message, confirmedCount, retrySafe: status === 'failed' };
}

// 完整读取根目录用于转存，递归只用于大小；上限、循环或子目录错误均保留已知部分。
export async function collectInventory({ readPage, signal, maxPages = 1000, maxEntries = 100000 }) {
  const entries = []; // 仅根目录条目，避免目录与子文件被重复转存。
  const folders = ['']; // 广度优先目录队列。
  const branches = new Map(); // 目录 ID -> 所属顶层项及相对路径，复用大小统计的同一次遍历。
  let memberBudget = 2048; // 每条分享最多留存这么多子文件路径，超限只报部分证据。
  const seenFolders = new Set(); // 防止异常目录环。
  const seenFiles = new Set(); // 相同文件 ID 只计一次大小。
  const reasons = new Set(); // 汇总错误，不保存网络响应中的凭据。
  let inventoryComplete = true; // 根清单完整才允许转存。
  let bytes = 0n; // 使用整数计算，避免 TB 级总量精度损失。
  let knownCount = 0; // 区分零字节文件与完全未知。
  let unknownCount = 0; // 未能确定的项目数量。
  let pages = 0; // 所有目录共享请求上限。
  let totalEntries = 0; // 防止异常服务端导致无限增长。
  for (let index = 0; index < folders.length; index += 1) {
    const parentId = folders[index]; // 当前目录的稳定 ID。
    const branch = branches.get(parentId);
    if (seenFolders.has(parentId)) { unknownCount += 1; reasons.add('目录结构重复'); continue; }
    seenFolders.add(parentId);
    const cursors = new Set(); // 当前目录已经使用的分页标记。
    const ids = new Set(); // 检查服务端忽略页码返回同一页。
    let cursor = ''; // 空串代表第一页。
    try {
      do {
        if (signal?.aborted) throw new Error('统计已取消');
        if (++pages > maxPages || totalEntries >= maxEntries) throw new Error('达到清单查询上限');
        if (cursors.has(cursor)) throw new Error('服务端分页重复');
        cursors.add(cursor);
        const page = await readPage({ parentId, cursor, signal }); // 适配器已转换为统一条目。
        if (!Array.isArray(page.items)) throw new Error('分享清单格式无效');
        for (const item of page.items) {
          if (!item.id || ids.has(String(item.id))) throw new Error('清单 ID 缺失或分页重复');
          ids.add(String(item.id));
          if (++totalEntries > maxEntries) throw new Error('达到清单查询上限');
          if (!parentId) entries.push(item);
          if (item.kind === 'folder' && !parentId) {
            item.members = []; item.membersComplete = true;
            branches.set(String(item.id), {root:item,parts:[]});
          } else if (branch) {
            const valid = typeof item.name === 'string' && !!item.name && item.name.length <= 255 &&
              !/[\/\\\u0000]/.test(item.name) && !['.','..'].includes(item.name) && branch.parts.length < 32;
            if (!valid || memberBudget <= 0 || (item.kind === 'folder' && branches.has(String(item.id)))) branch.root.membersComplete = false;
            else {
              const parts = [...branch.parts,item.name];
              if (item.kind === 'folder') branches.set(String(item.id), {root:branch.root,parts});
              else { branch.root.members.push({parts,bytes:byteString(item.bytes)}); memberBudget--; }
            }
          }
          if (item.kind === 'folder') {
            folders.push(String(item.id));
          } else if (!seenFiles.has(String(item.id))) {
            seenFiles.add(String(item.id));
            const size = byteString(item.bytes); // 目录大小不直接参与求和。
            if (size === null) { unknownCount += 1; reasons.add('部分文件大小未知'); }
            else { bytes += BigInt(size); knownCount += 1; }
          }
        }
        if (page.complete === false) throw new Error('服务端未提供完整清单');
        cursor = page.nextCursor == null ? '' : String(page.nextCursor);
      } while (cursor);
    } catch (error) {
      if (!parentId) inventoryComplete = false;
      if (branch) branch.root.membersComplete = false;
      unknownCount += 1;
      reasons.add(error.message);
    }
    if (pages >= maxPages || totalEntries >= maxEntries || signal?.aborted) {
      for (const pending of folders.slice(index + 1)) { const b = branches.get(pending); if (b) b.root.membersComplete = false; }
      if (index + 1 < folders.length) unknownCount += folders.length - index - 1;
      break;
    }
  }
  return { entries, inventoryComplete, size: {
    bytes: bytes.toString(), status: unknownCount ? (knownCount ? 'partial' : 'unknown') : 'complete',
    unknownCount, reason: [...reasons].join('；'),
  } };
}
