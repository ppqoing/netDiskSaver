// PikPak 网盘 API（OAuth2 Bearer token 鉴权；token 由 content/pikpak-sync.js 从网页登录态同步）。
// 接口与错误码语义参考开源项目 pikpak-go（https://git.runode.com/SVIP/pikpak-go）
// 及 alist/OpenList 的 PikPak 驱动，均为非官方接口，可能随服务端调整失效。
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

async function loadState() {
  const s = await chrome.storage.local.get(STORE_KEY);
  return s[STORE_KEY] || {};
}

export async function saveAuthSnapshot(snapshot) {
  const state = await loadState();
  const auth = globalThis.NSAuthSession.mergeSnapshot(state.auth || null, snapshot);
  await chrome.storage.local.set({ [STORE_KEY]: { ...state, auth, lastAuthError: null } });
}

export async function saveAuthIssue(issue) {
  const state = await loadState();
  await chrome.storage.local.set({
    [STORE_KEY]: {
      ...state,
      lastAuthError: {
        reason: String(issue.reason || 'missing_snapshot'),
        message: String(issue.message || ''),
        diagnostics: issue.diagnostics && typeof issue.diagnostics === 'object' ? issue.diagnostics : {},
        capturedAt: Date.now(),
      },
    },
  });
}

export async function clearAuth(reason = '') {
  const state = await loadState();
  await chrome.storage.local.set({ [STORE_KEY]: { ...state, auth: null, lastAuthError: reason } });
}

// ---------- 底层请求 ----------

async function rawJson(url, opts = {}) {
  // PikPak 走 Bearer token，不携带浏览器 Cookie
  const resp = await fetch(url, { credentials: 'omit', ...opts });
  let j = null;
  try {
    j = await resp.json();
  } catch {
    /* 非 JSON 响应 */
  }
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

async function refreshCaptcha(action, auth) {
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
  const state = await loadState();
  const nextAuth = { ...auth, captchaToken: j.captcha_token, capturedAt: Date.now() };
  await chrome.storage.local.set({ [STORE_KEY]: { ...state, auth: nextAuth, lastAuthError: null } });
  return nextAuth;
}

async function refreshTokenFlow() {
  const state = await loadState();
  const auth = state.auth;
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
    await chrome.storage.local.set({ [STORE_KEY]: { ...state, auth: nextAuth, lastAuthError: null } });
    return nextAuth;
  }
  await clearAuth('refresh_rejected');
  throw new AuthFlowError(
    'refresh_rejected',
    `PikPak 刷新凭证被拒绝${j && j.error_code ? `（code=${j.error_code}）` : ''}，请重新网页登录`,
    diagnostics(auth, j && j.error_code, j && j._httpStatus)
  );
}

function diagnostics(auth, errorCode, httpStatus) {
  return {
    sessionId: (auth && auth.sessionId) || '',
    accessExpiresAt: Number((auth && auth.accessExpiresAt) || 0),
    hasRefreshToken: Boolean(auth && auth.refreshToken),
    hasDeviceId: Boolean(auth && auth.deviceId),
    hasCaptchaToken: Boolean(auth && auth.captchaToken),
    errorCode: errorCode || 0,
    httpStatus: httpStatus || 0,
  };
}

function apiError(auth, code, j) {
  const desc = globalThis.NSAuthSession.redactSecrets(j.error_description || j.error || '');
  let detail = '';
  if (Array.isArray(j.error_details) && j.error_details.length) {
    const first = j.error_details[0];
    detail =
      first && (first.detail || first.message)
        ? globalThis.NSAuthSession.redactSecrets(first.detail || first.message)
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
  { method = 'GET', query, body, base = API_BASE } = {},
  retry = { token: false, captcha: false }
) {
  let state = await loadState();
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
    auth = await refreshTokenFlow();
    retry = { ...retry, token: true };
  }
  const url = base + path + (query ? `?${new URLSearchParams(query)}` : '');
  const headers = buildHeaders(auth);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const j = await rawJson(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });

  const code = j.error_code;
  if (!code) return j;
  if (!retry.token && ACCESS_ERROR_CODES.has(code)) {
    await refreshTokenFlow();
    return api(path, { method, query, body, base }, { ...retry, token: true });
  }
  if (!retry.captcha && code === 9) {
    const refreshed = await refreshCaptcha(`${method}:${path}`, auth);
    if (refreshed.captchaToken && refreshed.captchaToken !== auth.captchaToken) {
      return api(path, { method, query, body, base }, { ...retry, captcha: true });
    }
    throw new AuthFlowError(
      'needs_web_verification',
      'PikPak captcha 未更新，请打开 mypikpak.com 完成验证后重试',
      diagnostics(auth, code, j._httpStatus)
    );
  }
  if (code === 4126) {
    await clearAuth('refresh_rejected');
    throw new AuthFlowError('refresh_rejected', 'PikPak 登录态已失效，请重新网页登录', diagnostics(auth, code));
  }
  throw apiError(auth, code, j);
}

// ---------- 分享相关 ----------

async function getShareInfo(shareId, passCode) {
  return api('/drive/v1/share', {
    query: { share_id: shareId, pass_code: passCode || '', thumbnail_size: 'SIZE_LARGE', limit: '100' },
  });
}

async function getShareFiles(shareId, passCodeToken) {
  return api('/drive/v1/share/detail', {
    query: {
      parent_id: '',
      share_id: shareId,
      pass_code_token: passCodeToken || '',
      thumbnail_size: 'SIZE_LARGE',
      with_audit: 'true',
      limit: '100',
      filters: JSON.stringify({ phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } }),
    },
  });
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
async function mkdirp(dirPath) {
  const segs = String(dirPath).split('/').filter(Boolean);
  let parentId = '';
  for (const name of segs) {
    const list = await api('/drive/v1/files', {
      query: {
        parent_id: parentId,
        thumbnail_size: 'SIZE_LARGE',
        limit: '100',
        filters: JSON.stringify({ kind: { eq: 'drive#folder' }, name: { eq: name }, trashed: { eq: false } }),
      },
    });
    const hit = (list.files || []).find((f) => f.name === name && f.kind === 'drive#folder');
    if (hit) {
      parentId = hit.id;
      continue;
    }
    const created = await api('/drive/v1/files', {
      method: 'POST',
      body: { kind: 'drive#folder', parent_id: parentId, name },
    });
    if (!created || !created.id) throw new Error(`创建目录失败(${name})`);
    parentId = created.id;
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

export async function saveOne(parsed, dirPath) {
  const t = await getShareInfo(parsed.shareId, parsed.pwd);
  let err = shareStatusError(t, !!parsed.pwd);
  if (err) throw new Error(err);
  const d = await getShareFiles(parsed.shareId, t.pass_code_token);
  err = shareStatusError(d, !!parsed.pwd);
  if (err) throw new Error(err);
  const files = d.files || [];
  if (!files.length) throw new Error('分享为空或已失效');

  const parentId = await mkdirp(dirPath);
  await api('/drive/v1/share:batch_save', {
    method: 'POST',
    body: {
      share_id: parsed.shareId,
      file_ids: files.map((f) => f.id),
      parent_id: parentId,
      pass_code_token: t.pass_code_token || '',
    },
  });
  return { count: files.length };
}
