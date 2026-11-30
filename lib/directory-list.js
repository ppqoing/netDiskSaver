import { byteString } from './share-inventory.js';

// 名字必须是单个目录项；不能把分享里的名字解释成另一个绝对路径或父路径。
export const validPart = name => typeof name === 'string' && !!name && name !== '.' && name !== '..' && !/[\/\\\u0000]/.test(name);
export function pathParts(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('目标路径无效');
  const parts = path.split('/').filter(Boolean);
  if (parts.length > 128 || !parts.every(validPart)) throw new Error('目标路径无效或过深');
  return parts;
}

// 将三种平台的只读响应收敛为同一种条目；未知类型不冒充文件。
export function listedItem(id, name, kind, size) {
  if (id == null || !String(id) || !validPart(name) || !['file','folder'].includes(kind)) throw new Error('目标目录返回了无效条目');
  return {id:String(id), name, kind, bytes:kind === 'file' ? byteString(size) : null};
}

// 通过完整父清单逐级定位目录；歧义、同名文件或权限错误均不当作“未找到”。
export async function walkDirectory(path, root, list, signal) {
  let id = root;
  for (const part of pathParts(path)) {
    signal?.throwIfAborted();
    const hits = (await list(id)).filter(item => item.name === part);
    if (!hits.length) return null;
    if (hits.length !== 1 || hits[0].kind !== 'folder') throw new Error('目标路径有歧义或不是目录');
    id = hits[0].id;
  }
  signal?.throwIfAborted(); return list(id);
}
