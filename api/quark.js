// 夸克网盘网页版内部 API（Cookie 鉴权）。
// 接口与任务状态语义参考开源项目 quark-auto-save（https://github.com/Cp0204/quark-auto-save）：
// 转存任务轮询 /1/clouddrive/task，data.status === 2 表示完成，结果取 data.save_as.save_as_top_fids。
// 若 drive.quark.cn 请求异常，可尝试切换为 drive-pc.quark.cn。
const BASE = 'https://drive.quark.cn';

function qs(extra = {}) {
  return new URLSearchParams({ pr: 'ucpro', fr: 'pc', uc_param_str: '', ...extra }).toString();
}

function codeError(prefix, j) {
  const msg = j.message || j.msg || '';
  return new Error(`${prefix}：${msg || `code=${j.code}`}`);
}

async function jget(path, params = {}) {
  const resp = await fetch(`${BASE}${path}?${qs(params)}`, { credentials: 'include' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const j = await resp.json();
  if (j.code !== 0) throw codeError('夸克接口错误', j);
  return j;
}

async function jpost(path, body, params = {}) {
  const resp = await fetch(`${BASE}${path}?${qs(params)}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const j = await resp.json();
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

// 获取分享目录列表（单页，最多 100 条；超出需分页，暂不支持）
async function getDetail(pwdId, stoken, pdirFid) {
  const j = await jget('/1/clouddrive/share/sharepage/detail', {
    pwd_id: pwdId,
    stoken,
    pdir_fid: pdirFid || '0',
    force: '0',
    _page: '1',
    _size: '100',
    _fetch_banner: '0',
    _fetch_share: '1',
    _fetch_total: '1',
    _sort: 'file_type:asc,updated_at:desc',
  });
  return j.data || {};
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

export async function saveOne(parsed, dirPath) {
  const stoken = await getStoken(parsed.pwdId, parsed.pwd);
  const d = await getDetail(parsed.pwdId, stoken, '0');
  let list = d.list || [];
  // 分享里只有一个文件夹时，进入文件夹保存其内容（与 quark-auto-save 行为一致）
  if (list.length === 1 && list[0].dir) {
    const sub = await getDetail(parsed.pwdId, stoken, list[0].fid);
    if ((sub.list || []).length) list = sub.list;
  }
  if (!list.length) throw new Error('分享为空或已失效');

  const toFid = await mkdirp(dirPath);
  const save = await jpost(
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
  );
  const taskId = save.data && save.data.task_id;
  if (!taskId) throw new Error('未返回转存任务 ID');

  const task = await waitTask(taskId);
  const fids = task.save_as && task.save_as.save_as_top_fids;
  if (!Array.isArray(fids) || !fids.length) throw new Error('转存任务完成但未返回文件列表');
  return { count: fids.length };
}
