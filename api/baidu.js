// 百度网盘网页版内部 API（Cookie 鉴权）。
// 注意：均为非官方接口，可能随网页改版失效；errno 语义来自公开抓包资料，需在真实账号下实测确认。
import { collectInventory, readAllPages, byteString, transferResult } from '../lib/share-inventory.js';
import { fetchJson } from '../lib/network-request.js';
import { pathParts, listedItem } from '../lib/directory-list.js';
const BASE = 'https://pan.baidu.com';

// 直接列出指定个人目录，不创建目录；不存在时通过完整父目录复核，登录/权限异常单独抛出。
export async function listSavedDirectory(path, {signal} = {}) {
  const parts = pathParts(path), dir = '/' + parts.join('/');
  let missing = false;
  const files = await readAllPages(async cursor => {
    signal?.throwIfAborted();
    const page = Number(cursor || 1), num = 100;
    const params = new URLSearchParams({dir,page:String(page),num:String(num),order:'name',desc:'0',web:'1',app_id:'250528',clienttype:'0'});
    const data = await jfetch(BASE + '/api/list?' + params, {signal});
    if (data.errno === -9 && page === 1 && parts.length) { missing = true; return {items:[]}; }
    if (data.errno !== 0 || !Array.isArray(data.list)) throw errnoError('读取百度目标目录失败',data);
    const items = data.list.map(f => {
      const item = listedItem(f.fs_id,f.server_filename, String(f.isdir) === '1' ? 'folder' : String(f.isdir) === '0' ? 'file' : '', f.size);
      if (f.path !== (dir === '/' ? '' : dir) + '/' + item.name) throw new Error('百度返回的目录路径不一致');
      return item;
    });
    return {items,nextCursor:items.length >= num || data.has_more === 1 ? String(page + 1) : null};
  }, file => file.id);
  if (!missing) return files;
  const name = parts.pop(), parent = await listSavedDirectory('/' + parts.join('/'), {signal});
  if (!parent?.some(item => item.name === name)) return null;
  throw new Error('目标存在但百度未返回可读清单');
}

let _bdstoken = null;

async function jfetch(url, opts = {}, timeoutMs = 15000) {
  const { response: resp, data } = await fetchJson(url, { credentials: 'include', ...opts }, timeoutMs);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  if (!data) throw new Error('百度返回了无效响应');
  return data;
}

function formPost(url, data) {
  return jfetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: new URLSearchParams(data).toString(),
  });
}

function errnoError(prefix, j) {
  const msg = j.err_msg || j.show_msg || j.error_msg || '';
  return new Error(`${prefix}：errno=${j.errno}${msg ? ` ${msg}` : ''}`);
}

// 以服务端实际返回的目标文件清单确认完成，不能使用提交的文件数量冒充结果。
// 规范化网盘路径，只接受绝对路径并拒绝 .、..，防止把目录本身或别处文件当成已保存。
function normalizedRemotePath(value) {
  const raw = String(value || '');
  if (!raw.startsWith('/')) return '';
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) return '';
  return '/' + parts.join('/');
}

// 只接受目标目录下的直接或间接子项；目标目录本身、重复项和别处路径均不算完成证据。
function verifiedTargetPaths(files, destinationPath, expectedCount) {
  const expectedRoot = normalizedRemotePath(destinationPath);
  if (!expectedRoot || !Number.isInteger(expectedCount) || expectedCount <= 0 || !Array.isArray(files) || files.length !== expectedCount) {
    throw new Error('转存未完整确认：目标文件清单为空或数量不匹配，请检查目标目录，勿重复提交');
  }
  const paths = files.map((file) => normalizedRemotePath(file?.to));
  if (paths.some((path) => !path || path === expectedRoot || !path.startsWith(expectedRoot + '/')) || new Set(paths).size !== paths.length) {
    throw new Error('转存未完整确认：返回路径不在目标目录或存在重复项，请检查目标目录，勿重复提交');
  }
  return paths;
}

function confirmedTransferCount(result, expectedCount, destinationPath) {
  const files = result.extra?.list || result.list; // 同步结果位于 extra，异步结果直接位于 list。
  if (!Array.isArray(files) || !files.length) throw new Error('转存未确认：未返回已保存文件清单，请在百度网盘检查目标目录');
  const failed = files.find((file) => file.errno && Number(file.errno) !== 0);
  if (failed) throw errnoError('部分文件转存失败', failed);
  const targetPaths = verifiedTargetPaths(files, destinationPath, expectedCount);
  return { count: targetPaths.length, targetPaths };
}

// 超时和查询中断只代表结果未知；保留任务 ID，提醒用户先核对网盘而非重复提交。
function pendingTransfer(taskId, reason) {
  return {
    ok: false,
    pending: true,
    taskId,
    message: `${reason}（任务 ${taskId}）；转存可能仍在后台执行，请到百度网盘确认，勿重复提交`,
  };
}

// 查询异步转存直到成功或明确失败；最多轮询约一分钟，不重复提交转存请求。
async function waitTransferTask(taskId, shareId, uk, bdstoken, expectedCount, destinationPath) {
  const query = new URLSearchParams({
    taskid: taskId, shareid: String(shareId), from: String(uk), bdstoken,
    app_id: '250528', channel: 'chunlei', clienttype: '0', web: '1',
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000));
    let result; // 查询失败与任务执行失败分别处理，前者不能推断转存失败。
    try {
      result = await jfetch(`${BASE}/share/taskquery?${query}`);
    } catch (error) {
      return pendingTransfer(taskId, `任务查询中断：${error.message}`);
    }
    if (result.errno !== 0) return pendingTransfer(taskId, errnoError('任务查询失败', result).message);
    if (result.task_errno && Number(result.task_errno) !== 0) {
      throw errnoError('转存任务失败', { ...result, errno: result.task_errno });
    }
    if (result.status === 'failed') throw errnoError('转存任务失败', result);
    if (result.status === 'success') return confirmedTransferCount(result, expectedCount, destinationPath);
  }
  return pendingTransfer(taskId, '等待转存结果超时');
}

// 校验分享提取码；成功会由浏览器自动种下 BDCLND cookie（转存所需的 sekey）
async function verifyShare(shortSurl, pwd) {
  const url = `${BASE}/share/verify?surl=${encodeURIComponent(shortSurl)}&t=${Date.now()}&channel=chunlei&web=1&app_id=250528&clienttype=0`;
  const j = await formPost(url, { pwd: pwd || '', vcode: '', vcode_str: '' });
  if (j.errno !== 0) {
    const known = { '-12': '提取码错误', '-9': '链接失效或提取码错误', '105': '链接已失效' };
    throw new Error(known[String(j.errno)] || `提取码校验失败：errno=${j.errno}`);
  }
  return j;
}

// 无提取码的链接：访问一次分享页，种下 BDCLND cookie
async function touchSharePage(shortSurl) {
  const { response: resp, data: html } = await fetchJson(`${BASE}/s/1${encodeURIComponent(shortSurl)}`, { credentials: 'include' }, 15000, 'text');
  if (!resp.ok) throw new Error(`分享页访问失败：HTTP ${resp.status}`);
  // 仅认官方提取页的实际跳转或提取码输入框，普通公开分享不能因无密码误报。
  if (resp.url && new URL(resp.url).pathname === '/share/init' || /<input\b[^>]*\b(?:id|name)=["'](?:accessCode|access_code)["']/i.test(html || '')) throw new Error('该分享需要提取码');
}

// 获取分享文件列表（根目录一层）
async function listSharePage(shortSurl, page = 1, dir = '') {
  const url = `${BASE}/share/list?app_id=250528&channel=chunlei&web=1&page=${page}&num=100&order=time&desc=1&shorturl=${encodeURIComponent(shortSurl)}&root=${dir ? 0 : 1}&dir=${encodeURIComponent(dir)}`;
  const j = await jfetch(url);
  const data = j.data && typeof j.data === 'object' ? j.data : j;
  const errno = j.errno !== undefined ? j.errno : data.errno;
  if (errno !== 0 && errno !== undefined) throw errnoError('获取分享列表失败', j);
  const list = data.list || [];
  return {
    shareId: data.share_id !== undefined ? data.share_id : data.shareid,
    uk: data.uk !== undefined ? data.uk : data.share_uk,
    list,
    nextCursor: data.has_more === false || data.has_more === 0 || data.more === false || data.more === 0
      ? null : (list.length >= 100 ? String(Number(page) + 1) : null),
  };
}

// 读取全部根项供转存，绝不只提交首批 100 项。
async function listShare(shortSurl) {
  let metadata = {}; // 从首个响应保留分享身份，后续页可能不重复返回。
  const list = await readAllPages(async (cursor) => {
    const page = await listSharePage(shortSurl, Number(cursor || 1));
    if (!cursor) metadata = page;
    return { items: page.list, nextCursor: page.nextCursor, complete: true };
  }, (item) => item.fs_id);
  return { ...metadata, list };
}

// 分享清单和递归大小分开标记；根目录完整但子目录不可读时仍可转存整个目录。
export async function inspectShare(parsed, { signal } = {}) {
  if (parsed.pwd) await verifyShare(parsed.shortSurl, parsed.pwd);
  else await touchSharePage(parsed.shortSurl);
  const paths = new Map(); // fs_id 到分享内路径，递归查询使用 path。
  const result = await collectInventory({ signal, readPage: async ({ parentId, cursor }) => {
    if (parentId && !paths.get(parentId)) throw new Error('目录路径未知');
    const page = await listSharePage(parsed.shortSurl, Number(cursor || 1), paths.get(parentId) || '');
    return { items: page.list.map((file) => {
      const id = String(file.fs_id ?? '');
      if (file.path) paths.set(id, file.path);
      return { id, parentId, name: file.server_filename || file.filename || '', kind: Number(file.isdir) === 1 ? 'folder' : 'file', bytes: byteString(file.size) };
    }), nextCursor: page.nextCursor, complete: true };
  } });
  return { ok: result.entries.length > 0 && result.inventoryComplete, title: result.entries[0]?.name || '', ...result, maxChunkSize: 1, reason: result.size.reason };
}

async function getBdstoken() {
  if (_bdstoken) return _bdstoken;
  const fields = encodeURIComponent('["bdstoken"]');
  const j = await jfetch(`${BASE}/api/gettemplatevariable?clienttype=0&app_id=250528&web=1&fields=${fields}`);
  const token = j.result && j.result.bdstoken;
  if (!token) throw errnoError('获取 bdstoken 失败（可能未登录）', j);
  _bdstoken = token;
  return token;
}

// 读取 BDCLND cookie 作为转存的 sekey
async function getSekey() {
  const c = await chrome.cookies.get({ url: BASE, name: 'BDCLND' });
  return c && c.value ? decodeURIComponent(c.value) : '';
}

// 逐级创建目录，禁止同名自动改名；errno -8 时复用原路径，避免留下日期后缀空副本。
async function mkdirp(dirPath, bdstoken) {
  const segs = String(dirPath).split('/').filter(Boolean); // 按路径层级依次创建目录。
  let cur = ''; // 当前层的完整目录路径，必须与服务器返回值一致。
  for (const seg of segs) {
    cur += '/' + seg;
    const url = `${BASE}/api/create?a=commit&channel=chunlei&web=1&app_id=250528&bdstoken=${encodeURIComponent(bdstoken)}&clienttype=0`;
    const j = await formPost(url, { path: cur, isdir: '1', block_list: '[]', rtype: '0' });
    if (j.errno === -8) continue; // 已存在时不重命名、不覆盖，后续仍使用原目录。
    if (j.errno !== 0) throw errnoError(`创建目录失败(${cur})`, j);
    if (j.path !== cur) {
      throw new Error(`创建目录返回路径不一致：期望 ${cur}，实际 ${j.path || '未返回路径'}；已停止转存，请检查网盘目录`);
    }
  }
}

// 登录状态：先读 BDUSS Cookie，再用 quota 接口确认；返回详细诊断便于排查
export async function checkLogin() {
  const bduss = await chrome.cookies.get({ url: BASE, name: 'BDUSS' }).catch(() => null);
  const hasCookie = !!(bduss && bduss.value);
  try {
    const q = await jfetch(`${BASE}/api/quota?checkfree=1&checkexpire=1`);
    if (q.errno !== 0) {
      return {
        ok: false,
        message: hasCookie
          ? `检测到 BDUSS Cookie，但接口返回未登录(errno=${q.errno})，登录可能已过期，请重新登录`
          : `未检测到 BDUSS Cookie(errno=${q.errno})，请确认是在当前浏览器登录 pan.baidu.com 网页版`,
      };
    }
    let name = '';
    try {
      const fields = encodeURIComponent('["username"]');
      const t = await jfetch(`${BASE}/api/gettemplatevariable?clienttype=0&app_id=250528&web=1&fields=${fields}`);
      name = (t.result && t.result.username) || '';
    } catch (e) {
      /* 忽略，仅用于展示 */
    }
    return { ok: true, name };
  } catch (e) {
    return {
      ok: false,
      message: `${hasCookie ? '检测到 BDUSS Cookie' : '未检测到 BDUSS Cookie'}，接口请求失败：${e.message}`,
    };
  }
}

// 校验链接：提取码（如有）+ 分享列表非空
export async function validate(parsed) {
  try {
    if (parsed.pwd) {
      await verifyShare(parsed.shortSurl, parsed.pwd);
    } else {
      await touchSharePage(parsed.shortSurl);
    }
    const { list } = await listShare(parsed.shortSurl);
    if (!list.length) return { ok: false, message: '分享内容为空或已失效' };
    const first = list[0];
    return {
      ok: true,
      title: first.server_filename || first.filename || '',
      count: list.length,
    };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

// 转存单条链接到 dirPath（目录不存在会自动创建）
export async function saveOne(parsed, dirPath, batchOptions = null, beforeSubmit) {
  if (parsed.pwd) {
    await verifyShare(parsed.shortSurl, parsed.pwd);
  } else {
    await touchSharePage(parsed.shortSurl);
  }
  const { shareId, uk, list } = await listShare(parsed.shortSurl);
  if (!list.length) throw new Error('分享内容为空或已失效');
  if (shareId === undefined || uk === undefined) throw new Error('未能获取 shareid/uk');

  // 创建目录前检查文件 ID，避免缺失 ID 的分享只留下空目录。
  const selected = batchOptions ? list.filter((file) => batchOptions.entryIds.includes(String(file.fs_id))) : list; // 批量分段仅提交本段。
  if (batchOptions && (selected.length !== batchOptions.entryIds.length || !selected.length)) throw new Error('分享条目已改变，请重新校验');
  const fsids = selected.map((file) => file.fs_id);
  if (fsids.some((id) => !/^[1-9]\d*$/.test(String(id)))) throw new Error('分享文件 ID 缺失或无效，未创建保存目录');
  const bdstoken = await getBdstoken();
  const sekey = await getSekey();
  await mkdirp(dirPath, bdstoken);

  const qs = new URLSearchParams({
    shareid: String(shareId),
    from: String(uk),
    sekey,
    ondup: 'newcopy',
    async: '1',
    channel: 'chunlei',
    web: '1',
    app_id: '250528',
    bdstoken,
    clienttype: '0',
  });
  const receipt = { platform: 'baidu', taskId: '', shareId: String(shareId), ownerId: String(uk), expectedIds: fsids.map(String), destination: { path: dirPath, url: BASE + '/' } }; // 不含凭据的可恢复回执。
  if (batchOptions) await batchOptions.onCheckpoint(receipt);
  let j; // POST 之后的网络异常不能当成明确失败。
  beforeSubmit?.(); // 单页面板记录转存边界；读清单或准备目录失败不会被误判为已提交。
  try { j = await formPost(`${BASE}/share/transfer?${qs.toString()}`, {
    fsidlist: `[${fsids.join(',')}]`,
    path: dirPath,
  }); } catch (error) {
    if (batchOptions) return transferResult('pending', receipt, '提交结果未知：' + error.message);
    throw error;
  }
  if (j.errno !== 0) throw errnoError('转存失败', j);
  // 百度可能同步返回清单，也可能仅返回异步任务 ID；后者必须继续查任务。
  const taskId = String(j.task_id || j.taskid || '');
  if (batchOptions) {
    receipt.taskId = taskId === '0' ? '' : taskId;
    await batchOptions.onCheckpoint(receipt);
    if (receipt.taskId) return transferResult('pending', receipt, '任务已提交，正在等待确认');
    try {
      const evidence = confirmedTransferCount(j, fsids.length, dirPath);
      // 同步响应没有 taskId，保留经过白名单校验的目标路径，供恢复时区分“服务端已同步返回”与未提交。
      receipt.syncEvidence = { version: 1, targetPaths: evidence.targetPaths, count: evidence.count };
      await batchOptions.onCheckpoint(receipt);
      return transferResult('confirmed', receipt, '', evidence.count);
    }
    catch (error) { return transferResult('pending', receipt, error.message); }
  }
  if (taskId && taskId !== '0') {
    const evidence = await waitTransferTask(taskId, shareId, uk, bdstoken, fsids.length, dirPath);
    return evidence.count === undefined ? evidence : { count: evidence.count };
  }
  return { count: confirmedTransferCount(j, fsids.length, dirPath).count };
}

// 批量提交每段最多一个顶层项，使用已存在的一项转存形态，不猜测会员批量上限。
export async function saveChunk(parsed, options, onCheckpoint = async () => {}) {
  if (!Array.isArray(options.entryIds) || options.entryIds.length !== 1) throw new Error('每段必须恰好一个顶层项目');
  return saveOne(parsed, options.dirPath, { ...options, onCheckpoint });
}

// 单次只读查询供持久调度器轮询，绝不再次调用 share/transfer。
export async function confirmChunk(parsed, receipt, { signal } = {}) {
  if (!receipt?.taskId) return transferResult('pending', receipt, '无可查询回执，请手动检查目标目录');
  try {
    const bdstoken = await getBdstoken(); // 查询时重新获取当前登录凭据。
    const query = new URLSearchParams({ taskid: receipt.taskId, shareid: receipt.shareId, from: receipt.ownerId, bdstoken, app_id: '250528', channel: 'chunlei', web: '1', clienttype: '0' });
    const result = await jfetch(`${BASE}/share/taskquery?${query}`, { signal });
    if (result.errno !== 0) return transferResult('pending', receipt, '任务查询暂不可用');
    if (result.status === 'failed' || Number(result.task_errno || 0)) return { ...transferResult('failed', receipt, '转存任务失败，请检查目标目录'), retrySafe: false };
    if (result.status === 'success') {
      const evidence = confirmedTransferCount(result, receipt.expectedIds?.length, receipt.destination?.path);
      return transferResult('confirmed', receipt, '', evidence.count);
    }
    return transferResult('pending', receipt, '远端任务仍在执行');
  } catch (error) { return transferResult('pending', receipt, error.message); }
}
