// 夸克网盘网页版内部 API（Cookie 鉴权）。
// 接口与任务状态语义参考开源项目 quark-auto-save（https://github.com/Cp0204/quark-auto-save）：
// 转存任务轮询 /1/clouddrive/task，data.status === 2 表示完成，结果取 data.save_as.save_as_top_fids。
// 若 drive.quark.cn 请求异常，可尝试切换为 drive-pc.quark.cn。
import { collectInventory, readAllPages, byteString, transferResult } from '../lib/share-inventory.js';
import { fetchJson } from '../lib/network-request.js';
import { walkDirectory, listedItem } from '../lib/directory-list.js';
const BASE = 'https://drive.quark.cn';

// 个人盘用 file/sort 只读列目录，总数或分页异常时不能报告文件缺失。
export async function listSavedDirectory(path, {signal} = {}) {
  return walkDirectory(path, '0', parent => {
    let seen = 0, total;
    return readAllPages(async cursor => {
      signal?.throwIfAborted();
      const page = Number(cursor || 1);
      const data = await jget('/1/clouddrive/file/sort',{pdir_fid:parent,_page:page,_size:'100',_fetch_total:'1',_sort:'file_type:asc,file_name:asc'}, {signal});
      const count = data.metadata?._total;
      if (count == null || !/^\d+$/.test(String(count)) || Number(count)>100000 || (total !== undefined && total !== Number(count)) || !Array.isArray(data.data?.list)) throw new Error('夸克目录清单不完整');
      total = Number(count);
      const items = data.data.list.map(f => listedItem(f.fid,f.file_name,f.dir === true ? 'folder' : f.dir === false ? 'file' : '', f.size));
      seen += items.length;
      if (seen > total || (!items.length && seen < total)) throw new Error('夸克目录分页不完整');
      return {items,nextCursor:seen < total ? String(page+1) : null};
    }, item => item.id);
  }, signal);
}

function qs(extra = {}) {
  return new URLSearchParams({ pr: 'ucpro', fr: 'pc', uc_param_str: '', ...extra }).toString();
}

function codeError(prefix, j) {
  const msg = j.message || j.msg || '';
  return new Error(`${prefix}：${msg || `code=${j.code}`}`);
}

async function jget(path, params = {}, requestOptions = {}) {
  const { response: resp, data: j } = await fetchJson(`${BASE}${path}?${qs(params)}`, { credentials: 'include', ...requestOptions });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  if (!j) throw new Error('夸克返回了无效响应');
  if (j.code !== 0) throw codeError('夸克接口错误', j);
  return j;
}

async function jpost(path, body, params = {}) {
  const { response: resp, data: j } = await fetchJson(`${BASE}${path}?${qs(params)}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  if (!j) throw new Error('夸克返回了无效响应');
  if (j.code !== 0) throw codeError('夸克接口错误', j);
  return j;
}

// 获取分享 stoken（同时可验证提取码是否正确、分享是否存在）
async function getStoken(pwdId, passcode) {
  const j = await jpost('/1/clouddrive/share/sharepage/token', {
    pwd_id: pwdId,
    passcode: passcode || '',
  });
  return j.data.stoken;
}

// 单页读取保留总数，用于确认完整分页；目录 ID 同时用于递归大小。
async function getDetailPage(pwdId, stoken, pdirFid, page = 1) {
  const j = await jget('/1/clouddrive/share/sharepage/detail', {
    pwd_id: pwdId,
    stoken,
    pdir_fid: pdirFid || '0',
    force: '0',
    _page: String(page),
    _size: '100',
    _fetch_banner: '0',
    _fetch_share: '1',
    _fetch_total: '1',
    _sort: 'file_type:asc,updated_at:desc',
  });
  const data = j.data || {}; // 总数位于 metadata，不在 data 内。
  const total = Number(j.metadata?._total); // 无总数时继续读取到短页，不能只读一页。
  return { ...data, nextCursor: Number.isFinite(total) && page * 100 >= total ? null
    : ((data.list || []).length >= 100 ? String(Number(page) + 1) : null) };
}

// 完整列出一个目录，用于校验与转存。
async function getDetail(pwdId, stoken, pdirFid) {
  let metadata = {}; // 保留分享标题等首个响应信息。
  const list = await readAllPages(async (cursor) => {
    const page = await getDetailPage(pwdId, stoken, pdirFid, Number(cursor || 1));
    if (!cursor) metadata = page;
    return { items: page.list || [], nextCursor: page.nextCursor, complete: true };
  }, (item) => item.fid);
  return { ...metadata, list };
}

// 根清单用于转存，子目录逐层读取仅用于真实总大小。
export async function inspectShare(parsed, { signal } = {}) {
  const stoken = await getStoken(parsed.pwdId, parsed.pwd); // 临时令牌不进入任务存储。
  const result = await collectInventory({ signal, readPage: async ({ parentId, cursor }) => {
    const page = await getDetailPage(parsed.pwdId, stoken, parentId || '0', Number(cursor || 1));
    return { items: (page.list || []).map((file) => ({ id: String(file.fid ?? ''), parentId,
      name: file.file_name || '', kind: file.dir ? 'folder' : 'file', bytes: byteString(file.size) })), nextCursor: page.nextCursor, complete: true };
  } });
  return { ok: result.entries.length > 0 && result.inventoryComplete, title: result.entries[0]?.name || '', ...result, maxChunkSize: 1, reason: result.size.reason };
}

// 按路径查目录 fid；不存在则创建（夸克 mkdir 支持多级 dir_path 一次创建）
async function mkdirp(dirPath) {
  const norm = '/' + String(dirPath).split('/').filter(Boolean).join('/');
  const r = await jpost('/1/clouddrive/file/info/path_list', { file_path: [norm], namespace: '0' });
  const hit = (r.data || []).find((x) => x.file_path === norm);
  if (hit) return hit.fid;
  const m = await jpost('/1/clouddrive/file', {
    pdir_fid: '0',
    file_name: '',
    dir_path: norm,
    dir_init_lock: false,
  });
  if (!m.data || !m.data.fid) throw new Error('创建目录失败');
  return m.data.fid;
}

async function waitTask(taskId) {
  for (let retry = 0; retry < 120; retry++) {
    const j = await jget('/1/clouddrive/task', {
      task_id: taskId,
      retry_index: String(retry),
      __dt: String(Math.floor((1 + Math.random() * 4) * 60 * 1000)),
      __t: String(Date.now()),
    });
    if (j.data && j.data.status === 2) return j.data;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('转存任务超时');
}

export async function checkLogin() {
  const cookies = await chrome.cookies.getAll({ domain: '.quark.cn' }).catch(() => []);
  const names = new Set(cookies.map((c) => c.name));
  const hasCookie = ['__uid', '__pus', '__puus'].some((n) => names.has(n));
  try {
    const j = await jget('/1/clouddrive/member');
    const d = (j.data && j.data.data) || j.data || {};
    return { ok: true, name: d.nickname || '' };
  } catch (e) {
    return {
      ok: false,
      message: `${hasCookie ? '检测到夸克 Cookie' : '未检测到夸克登录 Cookie(__uid)'}，接口校验失败：${e.message}`,
    };
  }
}

export async function validate(parsed) {
  try {
    const stoken = await getStoken(parsed.pwdId, parsed.pwd);
    const d = await getDetail(parsed.pwdId, stoken, '0');
    const list = d.list || [];
    if (!list.length) return { ok: false, message: '分享为空或已失效' };
    return {
      ok: true,
      title: (d.share && d.share.title) || list[0].file_name || '',
      count: list.length,
    };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

export async function saveOne(parsed, dirPath, batchOptions = null, beforeSubmit) {
  const stoken = await getStoken(parsed.pwdId, parsed.pwd);
  const d = await getDetail(parsed.pwdId, stoken, '0');
  let list = d.list || [];
  // 分享里只有一个文件夹时，进入文件夹保存其内容（与 quark-auto-save 行为一致）
  if (!batchOptions && list.length === 1 && list[0].dir) {
    const sub = await getDetail(parsed.pwdId, stoken, list[0].fid);
    if ((sub.list || []).length) list = sub.list;
  }
  if (!list.length) throw new Error('分享为空或已失效');

  if (batchOptions) {
    list = list.filter((file) => batchOptions.entryIds.includes(String(file.fid)));
    if (!list.length || list.length !== batchOptions.entryIds.length) throw new Error('分享条目已改变，请重新校验');
  }

  const toFid = await mkdirp(dirPath);
  const receipt = { platform: 'quark', taskId: '', shareId: parsed.pwdId, expectedIds: list.map((file) => String(file.fid)), destination: { path: dirPath, id: toFid, url: 'https://pan.quark.cn/' } }; // 恢复查询不保存 stoken。
  if (batchOptions) await batchOptions.onCheckpoint(receipt);
  let save; // POST 期间断开不能判定服务端没有接受。
  beforeSubmit?.(); // 和百度、PikPak 共用“已提交后不盲目重试”的单页规则。
  try { save = await jpost(
    '/1/clouddrive/share/sharepage/save',
    {
      fid_list: list.map((f) => f.fid),
      fid_token_list: list.map((f) => f.share_fid_token),
      to_pdir_fid: toFid,
      pwd_id: parsed.pwdId,
      stoken,
      pdir_fid: '0',
      scene: 'link',
    },
    {
      app: 'clouddrive',
      __dt: String(Math.floor((1 + Math.random() * 4) * 60 * 1000)),
      __t: String(Date.now()),
    }
  ); } catch (error) {
    if (batchOptions) return transferResult('pending', receipt, '提交结果未知：' + error.message);
    throw error;
  }
  const taskId = save.data && save.data.task_id;
  if (batchOptions) {
    receipt.taskId = String(taskId || '');
    await batchOptions.onCheckpoint(receipt);
    return transferResult('pending', receipt, taskId ? '任务已提交，正在等待确认' : '未返回任务 ID，请手动核对');
  }
  if (!taskId) throw new Error('未返回转存任务 ID');

  const task = await waitTask(taskId);
  const fids = task.save_as && task.save_as.save_as_top_fids;
  if (!Array.isArray(fids) || !fids.length) throw new Error('转存任务完成但未返回文件列表');
  return { count: fids.length };
}

// 保守单项分段，不推断不同账号的批量配额上限。
export async function saveChunk(parsed, options, onCheckpoint = async () => {}) {
  if (!Array.isArray(options.entryIds) || options.entryIds.length !== 1) throw new Error('每段必须恰好一个顶层项目');
  return saveOne(parsed, options.dirPath, { ...options, onCheckpoint });
}

// 单次只读确认，由队列控制下一次查询时间。
export async function confirmChunk(parsed, receipt, { signal } = {}) {
  if (!receipt?.taskId) return transferResult('pending', receipt, '无可查询回执，请手动核对目标目录');
  const expectedIds = receipt.expectedIds;
  if (!Array.isArray(expectedIds) || !expectedIds.length || expectedIds.some((id) => typeof id !== 'string' || !id.trim()) || new Set(expectedIds).size !== expectedIds.length) {
    return transferResult('pending', receipt, '转存回执缺少有效的预期条目，无法确认，请手动核对目标目录');
  }
  try {
    const result = await jget('/1/clouddrive/task', { task_id: receipt.taskId, retry_index: '0' }, { signal });
    const task = result.data || {}; // 以实际文件列表确认，不能用预期数量代替。
    const fids = task.save_as?.save_as_top_fids;
    const validFids = Array.isArray(fids) && fids.length === expectedIds.length && fids.length > 0 &&
      fids.every((fid) => typeof fid === 'string' && fid.trim()) && new Set(fids).size === fids.length;
    if (task.status === 2 && validFids) return transferResult('confirmed', receipt, '', fids.length);
    if (task.status === 2 && Array.isArray(fids) && !validFids) return transferResult('pending', receipt, '任务完成但目标文件清单无效或不完整，尚未完整确认，无法确认');
    return transferResult('pending', receipt, '任务尚未完整确认');
  } catch (error) { return transferResult('pending', receipt, error.message); }
}
