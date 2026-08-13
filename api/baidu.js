// 百度网盘网页版内部 API（Cookie 鉴权）。
// 注意：均为非官方接口，可能随网页改版失效；errno 语义来自公开抓包资料，需在真实账号下实测确认。
const BASE = 'https://pan.baidu.com';

let _bdstoken = null;

async function jfetch(url, opts = {}) {
  const resp = await fetch(url, { credentials: 'include', ...opts });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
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
  const resp = await fetch(`${BASE}/s/1${encodeURIComponent(shortSurl)}`, { credentials: 'include' });
  if (!resp.ok) throw new Error(`分享页访问失败：HTTP ${resp.status}`);
  await resp.text(); // 触发 cookie 写入即可
}

// 获取分享文件列表（根目录一层）
async function listShare(shortSurl) {
  const url = `${BASE}/share/list?app_id=250528&channel=chunlei&web=1&page=1&num=100&order=time&desc=1&shorturl=${encodeURIComponent(shortSurl)}&root=1`;
  const j = await jfetch(url);
  const data = j.data && typeof j.data === 'object' ? j.data : j;
  const errno = j.errno !== undefined ? j.errno : data.errno;
  if (errno !== 0 && errno !== undefined) throw errnoError('获取分享列表失败', j);
  const list = data.list || [];
  return {
    shareId: data.share_id !== undefined ? data.share_id : data.shareid,
    uk: data.uk !== undefined ? data.uk : data.share_uk,
    list,
  };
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

// 逐级创建目录；errno -8 表示已存在，视为成功
async function mkdirp(dirPath, bdstoken) {
  const segs = String(dirPath).split('/').filter(Boolean);
  let cur = '';
  for (const seg of segs) {
    cur += '/' + seg;
    const url = `${BASE}/api/create?a=commit&channel=chunlei&web=1&app_id=250528&bdstoken=${encodeURIComponent(bdstoken)}&clienttype=0`;
    const j = await formPost(url, { path: cur, isdir: '1', block_list: '[]' });
    if (j.errno !== 0 && j.errno !== -8) throw errnoError(`创建目录失败(${cur})`, j);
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
export async function saveOne(parsed, dirPath) {
  if (parsed.pwd) {
    await verifyShare(parsed.shortSurl, parsed.pwd);
  } else {
    await touchSharePage(parsed.shortSurl);
  }
  const { shareId, uk, list } = await listShare(parsed.shortSurl);
  if (!list.length) throw new Error('分享内容为空或已失效');
  if (shareId === undefined || uk === undefined) throw new Error('未能获取 shareid/uk');

  const bdstoken = await getBdstoken();
  await mkdirp(dirPath, bdstoken);
  const sekey = await getSekey();

  const fsids = list.map((f) => f.fs_id).filter((x) => x !== undefined);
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
  const j = await formPost(`${BASE}/share/transfer?${qs.toString()}`, {
    fsidlist: `[${fsids.join(',')}]`,
    path: dirPath,
  });
  if (j.errno !== 0) throw errnoError('转存失败', j);
  return { count: fsids.length };
}
