import '../lib/parser.js';
import '../lib/panel-domains.js';

// 名称按宽窄、大小写和分隔符归一，仅用于比较；库中仍保留最早使用的写法。
const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,' ').trim();
export {normalized as resourceNameKey}; // 编辑页用相同规则搜索，保留显示原名。
const word = char => /[a-z0-9]/i.test(char || '');
export function matchResourceName(title, names = []) {
  const text = normalized(String(title || ''));
  let best = '', length = 0, ambiguous = false;
  for (const name of names) {
    const key = normalized(name);
    if (!key) continue;
    if (key === text) return name;
    let index = text.indexOf(key);
    while (index >= 0 && (word(key[0]) && word(text[index-1]) || word(key.at(-1)) && word(text[index+key.length]))) index = text.indexOf(key,index+1);
    if (index < 0 || key.length < length) continue;
    if (key.length > length) { best = name; length = key.length; ambiguous = false; }
    else if (normalized(best) !== key) ambiguous = true;
  }
  return ambiguous ? '' : best;
}

// 对可携带的偏好逐字段筛选；不接收凭据、文件句柄或历史批次。
function preferences(raw) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw new Error('无效的配置设置');
  const prefs = {};
  if ('rootPath' in raw) {
    if (typeof raw.rootPath !== 'string' || !raw.rootPath.trim() || /[\r\n\0]/.test(raw.rootPath)) throw new Error('目录前缀无效');
    prefs.rootPath = '/' + raw.rootPath.replace(/\\/g,'/').split('/').filter(Boolean).map(p => NSParser.sanitizeDirName(p.trim().replace(/\.{2,}/g,''))).filter(Boolean).join('/');
  }
  if ('panelDomains' in raw) {
    if (!Array.isArray(raw.panelDomains) || !raw.panelDomains.every(p => typeof p === 'string')) throw new Error('生效域名无效');
    prefs.panelDomains = NSPanelDomains.parse(raw.panelDomains.join('\n'));
  }
  if ('shortcut' in raw) {
    const s = raw.shortcut;
    if (!s || typeof s.key !== 'string' || !s.key || s.key.length > 30) throw new Error('快捷键无效');
    prefs.shortcut = {key:s.key,ctrl:!!s.ctrl,alt:!!s.alt,shift:!!s.shift,meta:!!s.meta};
  }
  return prefs;
}

// 共享名称库的读写入口；不同工作台用同一把锁合并，查询不触发授权或网络。
export function createResourceConfig(storage) {
  let tail = Promise.resolve(), cache;
  const db = () => storage || globalThis.chrome?.storage?.local;
  function serial(fn) {
    const run = () => globalThis.navigator?.locks ? navigator.locks.request('netdisk-saver-resource-config',fn) : fn();
    const result = tail.then(run); tail = result.catch(()=>{}); return result;
  }
  function merge(before, additions) {
    const seen = new Set(before.map(normalized)), result = [...before];
    for (const raw of additions) {
      const name = raw.trim(), key = normalized(name);
      if (key && name !== '未命名资源' && !seen.has(key)) { seen.add(key); result.push(name); }
    }
    return result;
  }
  async function names() {
    cache ??= Promise.resolve(db()?.get('resourceNames')).then(v=>v?.resourceNames || []).catch(error=>{cache=undefined;throw error;});
    return cache;
  }
  function invalidate() { cache = undefined; }
  function remember(values) {
    return serial(async()=>{
      if (!db()) return;
      const old = (await db().get('resourceNames')).resourceNames || [], next = merge(old,values);
      if (next.length !== old.length) await db().set({resourceNames:next});
      invalidate();
    });
  }
  // 每次只修改一个名称：在自动记名和导入共用的锁内重读，以原写法核对待改条目。
  function editName({action, original, value}) {
    return serial(async () => {
      if (!['add','rename','remove'].includes(action)) throw new Error('未知的名称操作');
      const store = db(), {resourceNames = []} = await store.get('resourceNames');
      const next = [...resourceNames], index = action === 'add' ? -1 : next.indexOf(original);
      if (action !== 'add' && index < 0) throw new Error('原名称已被修改或删除，请在最新列表中重新选择。');
      if (action === 'remove') next.splice(index, 1);
      else {
        const name = typeof value === 'string' ? value.trim() : '', key = normalized(name);
        if (!key || name === '未命名资源' || name.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
          throw new Error('请输入 1 至 200 字的有效资源名，不能只含符号、使用占位名或包含控制字符。');
        }
        if (next.some((item, i) => i !== index && normalized(item) === key)) throw new Error('该资源名已存在。');
        if (action === 'add') next.push(name);
        else next[index] = name;
      }
      await store.set({resourceNames:next});
      invalidate();
    });
  }
  async function exportConfig() {
    const {settings = {},resourceNames = []} = await db().get(['settings','resourceNames']);
    return {format:'netdisk-saver-preferences',version:1,settings:preferences(settings),resourceNames};
  }
  function importConfig(doc) {
    return serial(async()=>{
      if (doc?.format !== 'netdisk-saver-preferences' || doc.version !== 1 || !Array.isArray(doc.resourceNames) ||
          !doc.resourceNames.every(n=>typeof n === 'string' && n.trim() && n.length <= 200 && !/[\r\n\0]/.test(n))) throw new Error('不是有效的网盘快存配置');
      const prefs = preferences(doc.settings), current = await db().get(['settings','resourceNames']);
      const resourceNames = merge(current.resourceNames || [],doc.resourceNames);
      await db().set({settings:{...current.settings,...prefs},resourceNames}); invalidate();
      return resourceNames.length;
    });
  }
  return {names,invalidate,remember,editName,exportConfig,importConfig};
}
export const resourceConfig = createResourceConfig(); // 每个扩展页面只缓存一次名称快照。
