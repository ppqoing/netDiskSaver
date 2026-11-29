import {inspectPublicShare} from './public-share.js';
import {readPikpakPublicShare} from './pikpak-public.js';
// 旧版兼容和去重会话；后台现行的用户转存只走 pikpak-default.js，不使用这里的旧保存接口。
// 接口与错误码语义参考开源项目 pikpak-go（https://git.runode.com/SVIP/pikpak-go）
// 及 alist/OpenList 的 PikPak 驱动，均为非官方接口，可能随服务端调整失效。
import { collectInventory, readAllPages, byteString, transferResult } from '../lib/share-inventory.js';
import { fetchJson } from '../lib/network-request.js';
import { walkDirectory, listedItem, pathParts } from '../lib/directory-list.js';
import {verifySavedDirectory} from '../batch/verify-directory.js';
const API_BASE = 'https://api-drive.mypikpak.com';
const ABOUT_API_BASE = API_BASE;
const USER_BASE = 'https://user.mypikpak.com';

// 网页客户端参数（与 mypikpak.com 网页版一致）
const CLIENT_ID = 'YUMx5nI8ZU8Ap8pm';
const CLIENT_SECRET = 'dbw2OtmVEeuUvIptb1Coyg';
const CLIENT_VERSION = '2.0.0';
const PACKAGE_NAME = 'mypikpak.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36';
// captcha_sign 签名盐（Web 客户端）。注意：以 alist 驱动的版本为准（已实测通过），
// pikpak-go 仓库中第 1、5 项已过期（会报 error_code=3 invalid captcha_sign）。
const WEB_ALGORITHMS = [
  'C9qPpZLN8ucRTaTiUMWYS9cQvWOE',
  '+r6CQVxjzJV6LCV',
  'F',
  'pFJRC',
  '9WXYIDGrwTCz2OiVlgZa90qpECPD6olt',
  '/750aCr4lm/Sly/c',
  'RB+DT/gZCrbV',
  '',
  'CyLsf7hdkIRxRm215hl',
  '7xHvLi2tOYP0Y92b',
  'ZGTXXxu8E/MIWaEDB+Sm/',
  '1UI3',
  'E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO',
  'ihtqpG6FMt65+Xk+tWUH2',
  'NhXXU9rg4XXdzo7u5o',
];

const STORE_KEY = 'pikpak';
const ACCESS_ERROR_CODES = new Set([4122, 4121, 16]);

class AuthFlowError extends Error {
  constructor(reason, message, diagnostics = {}) {
    super(message);
    this.name = 'AuthFlowError';
    this.reason = reason;
    this.diagnostics = diagnostics;
  }
}

// ---------- 状态存储 ----------

async function loadState(browser = globalThis.chrome) {
  const s = await browser.storage.local.get(STORE_KEY);
  return s[STORE_KEY] || {};
}

// 一个后台内串行修改唯一认证记录；网络等待不持锁，提交时重新核对来源。
let writes = Promise.resolve();
const refreshes = new Map(); // 同一凭据、同类刷新只发一次。
function changeState(update, browser = globalThis.chrome) {
  const writing = writes.then(async () => {
    const current = await loadState(browser);
    const next = update(current);
    await browser.storage.local.set({ [STORE_KEY]: next });
    return next.auth;
  });
  writes = writing.catch(() => {});
  return writing;
}

// 任务归属与令牌分离：同账号刷新保持代际，清除或换号后旧任务永久失效。
export function sessionOwner(auth) {
  const subject = globalThis.NSAuthSession?.decodeJwt(auth?.accessToken || '')?.sub;
  const id = String(auth?.userId || subject || '').trim();
  return id && (!subject || id === String(subject)) ? id : '';
}

export function dedupOwner(state) {
  const id = sessionOwner(state?.auth);
  return id ? JSON.stringify([id, state.accountEpoch || 'existing']) : '';
}

export function saveAuthSnapshot(snapshot) {
  return changeState(state => {
    const id = sessionOwner(snapshot);
    const same = id && id === sessionOwner(state.auth);
    const auth = globalThis.NSAuthSession.mergeSnapshot(same ? state.auth : null, snapshot);
    return { ...state, auth, accountEpoch: same ? state.accountEpoch || 'existing' : crypto.randomUUID(), lastAuthError: null };
  });
}

export async function saveAuthIssue(issue) {
  await changeState(state => ({
    ...state,
    auth: null, // 官方页面无法确认账号，旧任务不再具备可验证身份。
    lastAuthError: {
      reason: String(issue.reason || 'missing_snapshot'),
      message: String(issue.message || ''),
      diagnostics: issue.diagnostics && typeof issue.diagnostics === 'object' ? issue.diagnostics : {},
      capturedAt: Date.now(),
    },
  }));
}

export function clearAuth(reason = '', browser = globalThis.chrome, expectedOwner) {
  return changeState(state => {
    if (expectedOwner !== undefined && (!expectedOwner || dedupOwner(state) !== expectedOwner)) {
      throw new AuthFlowError('session_changed', '账号已改变，请刷新页面');
    }
    return { ...state, auth: null, lastAuthError: reason };
  }, browser);
}

// 刷新结果只能写回发起请求的凭据版本，不允许覆盖更晚的官方同步。
function commitRefresh(expected, next, error = null, browser) {
  return changeState(state => {
    if (!state.auth || ['accessToken','refreshToken','captchaToken','sessionId','userId','capturedAt'].some(k => state.auth[k] !== expected[k])) {
      throw new AuthFlowError('session_changed', '账号会话已更新，请重试');
    }
    return { ...state, auth: next, lastAuthError: error };
  }, browser);
}

function shareRefresh(auth, action, run) {
  const key = JSON.stringify([auth.sessionId, auth.accessToken, auth.refreshToken, auth.capturedAt, action]);
  if (!refreshes.has(key)) refreshes.set(key, run().finally(() => refreshes.delete(key)));
  return refreshes.get(key);
}

// ---------- 底层请求 ----------

async function rawJson(url, opts = {}) {
  // PikPak 走 Bearer token，不携带浏览器 Cookie
  const { response: resp, data: j } = await fetchJson(url, { credentials: 'omit', ...opts });
  const result = j || {};
  Object.defineProperty(result, '_httpStatus', { value: resp.status, enumerable: false });
  if (!resp.ok && result.error_code === undefined) {
    throw new AuthFlowError('api_error', `PikPak 接口 HTTP ${resp.status}`, { httpStatus: resp.status });
  }
  return result;
}

// ---------- token / captcha ----------

function captchaSign(clientId, deviceId, timestamp) {
  let str = clientId + CLIENT_VERSION + PACKAGE_NAME + deviceId + timestamp;
  for (const a of WEB_ALGORITHMS) str = globalThis.NSMD5(str + a);
  return '1.' + str;
}

async function refreshCaptcha(action, auth, browser) {
  const clientId = auth.clientId || CLIENT_ID;
  if (clientId !== CLIENT_ID) {
    throw new AuthFlowError('client_mismatch', 'PikPak 网页客户端身份与扩展不兼容，请重新网页登录或更新扩展', diagnostics(auth));
  }
  if (!auth.deviceId) {
    throw new AuthFlowError(
      'needs_web_verification',
      'PikPak 缺少网页设备信息，请打开 mypikpak.com 完成验证后重试',
      diagnostics(auth, 9)
    );
  }
  // 时间戳取当前时间（实测可用；固定旧值会过期）
  const timestamp = String(Date.now());
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': UA,
    'X-Client-ID': clientId,
    'X-Device-ID': auth.deviceId,
    Authorization: `Bearer ${auth.accessToken}`,
  };
  if (auth.captchaToken) headers['X-Captcha-Token'] = auth.captchaToken;
  const j = await rawJson(`${USER_BASE}/v1/shield/captcha/init?client_id=${clientId}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action,
      // init 入参 captcha_token 一律传空：网页同步来的旧 token 会被拒签（code=3）
      captcha_token: '',
      client_id: clientId,
      device_id: auth.deviceId,
      meta: {
        client_version: CLIENT_VERSION,
        package_name: PACKAGE_NAME,
        user_id: auth.userId || '',
        timestamp,
        captcha_sign: captchaSign(clientId, auth.deviceId, timestamp),
      },
      redirect_uri: 'xlaccsdk01://xbase.cloud/callback?state=harbor',
    }),
  });
  if (j.url) {
    throw new AuthFlowError(
      'needs_web_verification',
      'PikPak 需要网页验证，请打开 mypikpak.com 完成验证后重试',
      diagnostics(auth, j.error_code, j._httpStatus)
    );
  }
  if (j.error_code || !j.captcha_token) {
    throw new AuthFlowError(
      'api_error',
      `PikPak captcha 初始化失败${j.error_code ? `（code=${j.error_code}）` : ''}`,
      diagnostics(auth, j.error_code, j._httpStatus)
    );
  }
  const nextAuth = { ...auth, captchaToken: j.captcha_token, capturedAt: Date.now() };
  return commitRefresh(auth, nextAuth, null, browser);
}

async function refreshTokenFlow(auth, browser) {
  if (!auth || !auth.refreshToken) {
    throw new AuthFlowError('access_expired', 'PikPak access token 已过期且没有可用 refresh token', diagnostics(auth));
  }
  const clientId = auth.clientId || CLIENT_ID;
  if (clientId !== CLIENT_ID) {
    throw new AuthFlowError('client_mismatch', 'PikPak 网页客户端身份与扩展不兼容，请重新网页登录或更新扩展', diagnostics(auth));
  }
  const j = await rawJson(`${USER_BASE}/v1/auth/token?client_id=${clientId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: auth.refreshToken,
    }),
  });
  if (j && !j.error_code && j.access_token) {
    const claims = globalThis.NSAuthSession.decodeJwt(j.access_token) || {};
    const nextAuth = {
      ...auth,
      accessToken: j.access_token,
      refreshToken: j.refresh_token || auth.refreshToken,
      userId: j.sub || claims.sub || auth.userId || '',
      accessIssuedAt: Number(claims.iat || 0) * 1000 || Date.now(),
      accessExpiresAt: Number(claims.exp || 0) * 1000 || Date.now() + 3_600_000,
      captchaToken: '',
      capturedAt: Date.now(),
    };
    if (sessionOwner(auth) && sessionOwner(nextAuth) !== sessionOwner(auth)) {
      throw new AuthFlowError('session_changed', '刷新返回的账号不一致，请重新同步');
    }
    return commitRefresh(auth, nextAuth, null, browser);
  }
  await commitRefresh(auth, null, 'refresh_rejected', browser);
  throw new AuthFlowError(
    'refresh_rejected',
    `PikPak 刷新凭证被拒绝${j && j.error_code ? `（code=${j.error_code}）` : ''}，请重新网页登录`,
    diagnostics(auth, j && j.error_code, j && j._httpStatus)
  );
}

function diagnostics(auth, errorCode, httpStatus) {
  return {
    accessExpiresAt: Number((auth && auth.accessExpiresAt) || 0),
    hasRefreshToken: Boolean(auth && auth.refreshToken),
    hasDeviceId: Boolean(auth && auth.deviceId),
    hasCaptchaToken: Boolean(auth && auth.captchaToken),
    errorCode: errorCode || 0,
    httpStatus: httpStatus || 0,
  };
}

function apiError(auth, code, j) {
  // 服务端若回显短凭据，单靠外形识别无法脱敏；逐个剔除当前敏感字段。
  const redact = value => {
    let text = globalThis.NSAuthSession.redactSecrets(value);
    for (const key of ['accessToken', 'refreshToken', 'captchaToken', 'sessionId', 'deviceId', 'deviceSign']) {
      if (auth?.[key]) text = text.replaceAll(auth[key], '[凭证已隐藏]');
    }
    return text;
  };
  const desc = redact(j.error_description || j.error || '');
  let detail = '';
  if (Array.isArray(j.error_details) && j.error_details.length) {
    const first = j.error_details[0];
    detail =
      first && (first.detail || first.message)
        ? redact(first.detail || first.message)
        : '';
  }
  return new AuthFlowError(
    'api_error',
    `PikPak 接口错误 code=${code}${desc ? `：${desc}` : ''}${detail && detail !== desc ? `（${detail}）` : ''}`,
    diagnostics(auth, code, j._httpStatus)
  );
}

function buildHeaders(auth) {
  const headers = {
    'User-Agent': UA,
    'X-Client-ID': auth.clientId || CLIENT_ID,
    Authorization: `Bearer ${auth.accessToken}`,
  };
  if (auth.deviceId) headers['X-Device-ID'] = auth.deviceId;
  if (auth.captchaToken) headers['X-Captcha-Token'] = auth.captchaToken;
  return headers;
}

async function api(
  path,
  { method = 'GET', query, body, base = API_BASE, owner, browser, expectedOwner, beforeSubmit, signal } = {},
  retry = { token: false, captcha: false }
) {
  let state = await loadState(browser);
  const requiredOwner = owner ?? expectedOwner ?? retry.expectedOwner;
  if (requiredOwner !== undefined && (!requiredOwner || dedupOwner(state) !== requiredOwner)) {
    throw new AuthFlowError('session_changed', '无法确认原操作账号，请重新校验');
  }
  let auth = state.auth;
  if (!auth || !auth.accessToken) {
    const issue = state.lastAuthError && typeof state.lastAuthError === 'object' ? state.lastAuthError : null;
    throw new AuthFlowError(
      (issue && issue.reason) || 'missing_snapshot',
      (issue && issue.message) || '未同步 PikPak 登录态，请打开 mypikpak.com 网页版登录',
      (issue && issue.diagnostics) || diagnostics(auth)
    );
  }
  if (!auth.deviceId) {
    throw new AuthFlowError(
      'missing_device_context',
      '未同步 PikPak 网页设备信息，请保持 mypikpak.com 已登录并刷新页面后重试',
      diagnostics(auth)
    );
  }
  if (!retry.token && Number(auth.accessExpiresAt || 0) <= Date.now() + 60_000) {
    auth = await shareRefresh(auth, 'access', () => refreshTokenFlow(auth, browser));
    retry = { ...retry, token: true };
  }
  const url = base + path + (query ? `?${new URLSearchParams(query)}` : '');
  const headers = buildHeaders(auth);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const options = { method, headers, signal, body: body !== undefined ? JSON.stringify(body) : undefined };
  if(requiredOwner!==undefined && dedupOwner(await loadState(browser))!==requiredOwner)
    throw new AuthFlowError('session_changed','账号已改变，操作未发送');
  beforeSubmit?.(); // 调用方区分提交前失败与已发出写入；只在真正的转存请求使用。
  const j = owner === undefined ? await rawJson(url, options) : await readDedupResponse(url, options);

  const code = j.error_code;
  if (!code) return j;
  // 所有写入只发一次；分享或去重需验证时交还官网，不在后台模拟验证或重发请求。
  if (method !== 'GET' || (owner !== undefined || expectedOwner !== undefined) && Number(code) === 9) {
    throw new AuthFlowError(Number(code) === 9 ? 'needs_web_verification' : 'api_error',
      Number(code) === 9 ? 'PikPak 要求在官网完成验证，请核对本次操作' : 'PikPak 请求未获确认', diagnostics(auth, code, j._httpStatus));
  }
  if (!retry.token && ACCESS_ERROR_CODES.has(code)) {
    await shareRefresh(auth, 'access', () => refreshTokenFlow(auth, browser));
    return api(path, { method, query, body, base, owner, browser, signal }, { ...retry, expectedOwner: requiredOwner ?? (dedupOwner(state) || undefined), token: true });
  }
  if (!retry.captcha && code === 9) {
    const action = `${method}:${path}`;
    const refreshed = await shareRefresh(auth, action, () => refreshCaptcha(action, auth, browser));
    if (refreshed.captchaToken && refreshed.captchaToken !== auth.captchaToken) {
      return api(path, { method, query, body, base, owner, browser }, { ...retry, expectedOwner: requiredOwner ?? (dedupOwner(state) || undefined), captcha: true });
    }
    throw new AuthFlowError(
      'needs_web_verification',
      'PikPak captcha 未更新，请打开 mypikpak.com 完成验证后重试',
      diagnostics(auth, code, j._httpStatus)
    );
  }
  if (code === 4126) {
    await commitRefresh(auth, null, 'refresh_rejected', browser);
    throw new AuthFlowError('refresh_rejected', 'PikPak 登录态已失效，请重新网页登录', diagnostics(auth, code));
  }
  throw apiError(auth, code, j);
}

// 去重元数据必须是有效 JSON；只允许回收接口成功时返回空正文。
async function readDedupResponse(url, options) {
  const { response, data } = await fetchJson(url, { credentials: 'omit', ...options }, 15000, 'text');
  const status = response.status;
  let value;
  try { value = data ? JSON.parse(data) : null; } catch { value = null; }
  if (!response.ok && !value?.error_code) {
    const retry = response.headers?.get('Retry-After');
    const retryAfterMs = retry == null ? undefined : Number.isFinite(Number(retry))
      ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    throw Object.assign(new Error('网盘接口请求失败'), { status, retryAfterMs, kind: status === 401 || status === 403 ? 'auth' : 'api' });
  }
  if (!value && data === '' && options.method === 'POST') value = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('网盘响应不完整'), { kind: 'network' });
  if (value.error && !value.error_code) throw Object.assign(new Error('网盘未接受请求'), { kind: 'api', status });
  Object.defineProperty(value, '_httpStatus', { value: status });
  return value;
}

// 只暴露列目录、复核元数据及移入回收站，不能由外部消息指定任意地址。
export function createDedupClient(browser, owner) {
  async function request(path, options) {
    try {
      const data = await api(path, { ...options, browser, owner });
      if (!owner || dedupOwner(await loadState(browser)) !== owner) throw new AuthFlowError('session_changed', '账号已变更，请重新扫描');
      return data;
    } catch (error) {
      const kind = error.kind || (error instanceof AuthFlowError ? (error.reason === 'api_error' ? 'api' : 'auth') : 'network');
      throw Object.assign(new Error('去重请求未完成'), { kind, reason: error.reason || kind, status: error.status || error.diagnostics?.httpStatus, retryAfterMs: error.retryAfterMs, operation: path.split('?')[0] });
    }
  }
  return {
    async listFolderPage({ parentId = '', pageToken }) {
      const query = { parent_id: parentId, limit: '500', with_audit: 'true', filters: JSON.stringify({ phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } }) };
      if (pageToken) query.page_token = pageToken;
      const page = await request('/drive/v1/files', { query });
      if (!Array.isArray(page.files)) throw Object.assign(new Error('缺少文件列表'), { kind: 'network' });
      return { files: page.files, nextPageToken: page.next_page_token || '' };
    },
    getFile(id) { return request('/drive/v1/files/' + encodeURIComponent(id)); },
    trashFiles(ids) { return request('/drive/v1/files:batchTrash', { method: 'POST', body: { ids } }); },
  };
}

// 核验只读当前账号非回收站清单，逐页复核账号，旧账号的保存不能拿新账号文件作证。
export async function listSavedDirectory(path, {signal,inspectionKey:expectedKey} = {}) {
  signal?.throwIfAborted();
  const owner = dedupOwner(await loadState());
  if (!owner || (expectedKey !== undefined && expectedKey !== await inspectionKey(owner))) throw new Error('PikPak 未登录或核验账号已变更');
  return walkDirectory(path, '', parent => directoryItems(parent, owner, signal), signal);
}

// 定位、创建前检查、保存后核验共用同一清单；歧义、换号或截断均不得被解释为“目录不存在”。
async function directoryItems(parent,owner,signal) {
  return readAllPages(async cursor => {
    signal?.throwIfAborted();
    const query = {parent_id:parent,limit:'500',filters:JSON.stringify({trashed:{eq:false},phase:{eq:'PHASE_TYPE_COMPLETE'}})};
    if (cursor) query.page_token = cursor;
    const data = await api('/drive/v1/files', {owner,query,signal});
    if (owner !== dedupOwner(await loadState())) throw new Error('PikPak 核验时账号已变更');
    const token = data.next_page_token;
    if (!Array.isArray(data.files) || (token != null && typeof token !== 'string') || (token == null && data.files.length >= 500)) throw new Error('PikPak 目录分页不完整');
    // 查询已限定父目录、非回收站、已完成；若服务端返回相反证据，则整页不可用于确认或补存。
    if(data.files.some(f=>!f || (f.parent_id!=null && f.parent_id!==parent) || f.trashed===true || (f.phase && f.phase!=='PHASE_TYPE_COMPLETE')))throw Error('PikPak 返回的清单与父目录或文件状态不符');
    return {items:data.files.map(f => listedItem(f.id,f.name,f.kind === 'drive#file' ? 'file' : f.kind === 'drive#folder' ? 'folder' : '',f.size)),nextCursor:token};
  }, item => item.id);
}

// ---------- 分享相关 ----------

async function getShareInfo(shareId, passCode, expectedOwner) {
  return api('/drive/v1/share', {
    expectedOwner,
    query: { share_id: shareId, pass_code: passCode || '', thumbnail_size: 'SIZE_LARGE', limit: '100' },
  });
}

async function getShareFilesPage(shareId, passCodeToken, parentId = '', pageToken = '', expectedOwner) {
  return api('/drive/v1/share/detail', {
    expectedOwner,
    query: {
      parent_id: parentId,
      page_token: pageToken,
      share_id: shareId,
      pass_code_token: passCodeToken || '',
      thumbnail_size: 'SIZE_LARGE',
      with_audit: 'true',
      limit: '100',
      filters: JSON.stringify({ phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } }),
    },
  });
}

// 若满页却不提供分页信息，则停止而不把首批误当成完整清单。
function sharePage(data) {
  const items = data.files || [];
  return { items, nextCursor: data.next_page_token || null, complete: 'next_page_token' in data || items.length < 100 };
}

// 读取完整根清单，旧的单页校验与保存也不会再截断。
async function getShareFiles(shareId, passCodeToken, expectedOwner) {
  let metadata = {}; // 分享状态和名称来自第一页。
  const files = await readAllPages(async (cursor) => {
    const data = await getShareFilesPage(shareId, passCodeToken, '', cursor, expectedOwner);
    if (!cursor) metadata = data;
    const error = shareStatusError(data, !!passCodeToken);
    if (error) throw new Error(error);
    return sharePage(data);
  }, (item) => item.id);
  return { ...metadata, files };
}

// 多目录分页统计，不将帖子标题或文件夹的表面大小作为真实总量。
export async function inspectShare(parsed, { signal } = {}) {
  const owner = dedupOwner(await loadState());
  const info = await getShareInfo(parsed.shareId, parsed.pwd, owner);
  const error = shareStatusError(info, !!parsed.pwd);
  if (error) throw new Error(error);
  const result = await collectInventory({ signal, readPage: async ({ parentId, cursor }) => {
    const data = await getShareFilesPage(parsed.shareId, info.pass_code_token, parentId, cursor, owner);
    const issue = shareStatusError(data, !!parsed.pwd);
    if (issue) throw new Error(issue);
    const page = sharePage(data);
    return { ...page, items: page.items.map((file) => ({ id: String(file.id ?? ''), parentId, name: file.name || '',
      kind: file.kind === 'drive#folder' ? 'folder' : 'file', bytes: byteString(file.size) })) };
  } });
  if (owner !== dedupOwner(await loadState())) throw new AuthFlowError('session_changed', '账号已变更，请重新校验');
  return { ok: result.entries.length > 0 && result.inventoryComplete, title: result.entries[0]?.name || '', ...result, inspectionKey: await inspectionKey(owner), maxChunkSize: 1, reason: result.size.reason };
}

// 可用性不依赖账号；官网首屏信息足够时不打开标签页，也不刷新登录或执行转存。
export async function inspectAvailability(parsed,options={}) {
  const visible=await readPikpakPublicShare(parsed,options);
  if(visible.status!=='unconfirmed'||options.signal?.aborted||parsed.folderPath)return visible; // 根分享可读不等于指定目录可读。
  return inspectPublicShare(parsed,options);
}

// 批次只持久化检查归属的摘要，不将账号、设备或凭据嵌入检查记录。
async function inspectionKey(owner) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('pikpak-inspect:' + owner));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

// 返回错误文案；状态正常返回 null
function shareStatusError(j, hasPwd) {
  const st = j && j.share_status;
  if (!st || st === 'OK') return null;
  if (st === 'PASS_CODE_EMPTY') return hasPwd ? '提取码错误' : '该分享需要提取码';
  if (st === 'PASS_CODE_ERROR') return '提取码错误';
  return j.share_status_text || `分享状态异常：${st}`;
}

// 逐级查找/创建目录，返回末级目录 id（根目录为 ''）
async function mkdirp(dirPath, expectedOwner) {
  let parentId = '';
  for (const name of pathParts(dirPath)) {
    const hits=(await directoryItems(parentId,expectedOwner)).filter(f=>f.name===name);
    if(hits.length>1 || hits.length && hits[0].kind!=='folder')throw Error('PikPak 目标路径有歧义或不是文件夹');
    if (hits.length) {
      parentId = hits[0].id;
      continue;
    }
    const created = await api('/drive/v1/files', {
      expectedOwner,
      method: 'POST',
      body: { kind: 'drive#folder', parent_id: parentId, name },
    });
    const folder=created?.file||created;
    if (!folder?.id || folder.kind!=='drive#folder'||folder.name!==name||folder.parent_id!==parentId ||
      dedupOwner(await loadState())!==expectedOwner)throw Error('PikPak 未能确认新目录的位置或账号，不再提交转存');
    parentId = folder.id;
  }
  return parentId;
}

// ---------- 对外接口 ----------

export async function checkLogin() {
  try {
    const j = await api('/drive/v1/about', { base: ABOUT_API_BASE });
    if (j && j.quota) {
      const used = (Number(j.quota.usage || 0) / 1073741824).toFixed(1);
      return { ok: true, name: `已用 ${used}GB` };
    }
    return { ok: true, name: '' };
  } catch (e) {
    return {
      ok: false,
      reason: e.reason || 'api_error',
      message: e.message,
      diagnostics: e.diagnostics || {},
    };
  }
}

export async function validate(parsed) {
  try {
    const t = await getShareInfo(parsed.shareId, parsed.pwd);
    let err = shareStatusError(t, !!parsed.pwd);
    if (err) return { ok: false, message: err };
    const d = await getShareFiles(parsed.shareId, t.pass_code_token);
    err = shareStatusError(d, !!parsed.pwd);
    if (err) return { ok: false, message: err };
    const files = d.files || [];
    if (!files.length) return { ok: false, message: '分享为空或已失效' };
    return {
      ok: true,
      title: (d.file_info && d.file_info.name) || files[0].name || '',
      count: files.length,
    };
  } catch (e) {
    return { ok: false, reason: e.reason || 'api_error', message: e.message, diagnostics: e.diagnostics || {} };
  }
}

export async function saveOne(parsed, dirPath, batchOptions = null, beforeSubmit) {
  dirPath='/'+pathParts(dirPath).join('/');
  const owner = dedupOwner(await loadState());
  if(!owner)throw new AuthFlowError('login_required','请先在 PikPak 官网登录并确认当前账号');
  const key=await inspectionKey(owner);
  if (batchOptions && batchOptions.inspectionKey !== key) {
    throw new AuthFlowError('session_changed', '当前账号与原检查不符或缺少账号标记，请重新校验');
  }
  const t = await getShareInfo(parsed.shareId, parsed.pwd, owner);
  let err = shareStatusError(t, !!parsed.pwd);
  if (err) throw new Error(err);
  const d = await getShareFiles(parsed.shareId, t.pass_code_token, owner);
  err = shareStatusError(d, !!parsed.pwd);
  if (err) throw new Error(err);
  let files = d.files || [];
  if (!files.length) throw new Error('分享为空或已失效');
  const declared=t.file_num??t.file_count;
  if(declared!=null && (!/^\d+$/.test(String(declared)) || Number(declared)!==files.length))throw Error('PikPak 分享数量已变化，未创建目录或转存');
  if (batchOptions) {
    files = files.filter((file) => batchOptions.entryIds.includes(String(file.id)));
    if (!files.length || files.length !== batchOptions.entryIds.length) throw new Error('分享条目已改变，请重新校验');
  }

  const ids=files.map(file=>String(file.id));
  let expectedEntries=files.map(f=>listedItem(f.id,f.name,f.kind==='drive#file'?'file':f.kind==='drive#folder'?'folder':'',f.size));
  if(new Set(expectedEntries.map(f=>f.name)).size!==files.length)throw Error('分享中的同名条目无法按目标目录区分，请在 PikPak 官网处理');
  if(expectedEntries.some(f=>f.kind==='folder')){
    const detail=await inspectShare(parsed);
    if(!detail.ok || detail.inspectionKey!==key)throw Error('PikPak 文件夹清单已变化，请重新校验');
    expectedEntries=ids.map(id=>detail.entries.find(f=>f.id===id));
    if(expectedEntries.some(f=>!f))throw Error('分享文件夹已变更，未提交转存');
  }
  const receipt = { platform:'pikpak',taskId:'',shareId:parsed.shareId,expectedIds:ids,destination:{path:dirPath,url:'https://mypikpak.com/drive/all'} };
  const match=(read=listSavedDirectory)=>verifySavedDirectory({listSavedDirectory:read},parsed,{inspectionKey:key,expectedEntries,chunks:[{entryIds:ids}]},dirPath,{signal:batchOptions?.signal});
  const confirmed=message=>batchOptions?transferResult('confirmed',receipt,message,files.length):{ok:true,count:files.length,message};
  // 沿用核对时读到的目标根清单。遇到未完整到达的文件夹或同名异内容时不覆盖，也不再提交一份。
  const occupied=new Set();
  const before=await match(async(path,options)=>{
    const list=await listSavedDirectory(path,options);
    if(path===dirPath)for(const file of list||[])occupied.add(file.name);
    return list;
  });
  if(before.status==='confirmed')return confirmed('PikPak 目标目录中已有全部对应文件，未重复提交');
  if(before.status==='unconfirmed'||before.status==='unsupported')throw Error('PikPak 尚不能安全定位目标：'+before.message);
  const existing=new Set(before.confirmedIds),missing=files.filter(f=>!existing.has(String(f.id)));
  if(missing.some(f=>occupied.has(f.name)))throw Error('PikPak 目标目录有同名但内容未核实的项目，未覆盖或重复转存');
  const parentId=await mkdirp(dirPath,owner);
  receipt.destination.id=parentId;
  if (batchOptions) await batchOptions.onCheckpoint(receipt);
  let attempted=false;
  try { await api('/drive/v1/share:batch_save', {
    expectedOwner: owner, beforeSubmit(){attempted=true;beforeSubmit?.();},
    method: 'POST',
    body: {
      share_id: parsed.shareId,
      file_ids: missing.map(f=>f.id),
      parent_id: parentId,
      pass_code_token: t.pass_code_token || '',
    },
  }); } catch (error) {if(!attempted)throw error;}
  // 即使回包丢失也先核对目标；HTTP 成功或其他目录里有同名文件都不能代替目标目录证据。
  const after=await match();if(after.status==='confirmed')return confirmed('已在 PikPak 目标目录核对全部对应文件');
  const message='PikPak 转存待核对：'+after.message+'；不会自动重复提交。';
  return batchOptions?transferResult('pending',receipt,message):{ok:false,pending:true,retrySafe:false,message};
}

// 保守单项分段；不把接受请求当成保存完成。
export async function saveChunk(parsed, options, onCheckpoint = async () => {}) {
  if (!Array.isArray(options.entryIds) || options.entryIds.length !== 1) throw new Error('每段必须恰好一个顶层项目');
  return saveOne(parsed, options.dirPath, { ...options, onCheckpoint });
}

// 未验证过的查询协议不猜测；由控制台提供目标目录和人工核对入口。
export async function confirmChunk(parsed, receipt, { signal } = {}) {
  // 当前 PikPak 接口没有已验证的任务查询回执；signal 保留统一只读核验接口形态，不能借此发起任何写请求。
  return transferResult('pending', receipt, 'PikPak 尚无可靠完成回执，请核对目标目录；不会重复提交');
}
