// 后台服务：消息路由 + 网盘 API 调用（在扩展上下文中发请求，不受页面 CORS 限制，自动携带已登录 Cookie / 已同步 token）
import './lib/md5.js';
import './lib/parser.js';
import './lib/auth-session.js';
import * as baidu from './api/baidu.js';
import * as quark from './api/quark.js';
import * as pikpak from './api/pikpak.js';

const APIS = { baidu, quark, pikpak };
// 迅雷当前只参与链接识别和本地记录，不调用不存在的校验或转存 API。
const LOCAL_ONLY_PLATFORM_MESSAGE = '迅雷链接仅支持识别和本地记录，暂不支持校验或转存';
const LOGIN_URLS = {
  baidu: 'https://pan.baidu.com/',
  quark: 'https://pan.quark.cn/',
  pikpak: 'https://mypikpak.com/',
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  route(msg, sender)
    .then((r) => sendResponse(r))
    .catch((err) => sendResponse({ ok: false, message: String((err && err.message) || err) }));
  return true; // 异步响应
});

// 点击工具栏图标打开配置页
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

// 网盘接口校验请求头：百度要求 Referer（缺失时 verify 返回 errno=2），
// 夸克拒绝 chrome-extension:// 的 Origin（返回 Invalid CORS request）。
// fetch 无法自定义这两个头，用 declarativeNetRequest 会话规则改写，仅作用于本扩展发起的请求。
async function setupHeaderRules() {
  const mk = (id, domains, headers) => ({
    id,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: headers },
    condition: {
      requestDomains: domains,
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest'],
    },
  });
  const rules = [
    mk(1, ['pan.baidu.com'], [{ header: 'Referer', operation: 'set', value: 'https://pan.baidu.com/' }]),
    mk(2, ['drive.quark.cn', 'pan.quark.cn'], [
      { header: 'Origin', operation: 'remove' },
      { header: 'Referer', operation: 'set', value: 'https://pan.quark.cn/' },
    ]),
    mk(3, ['api-drive.mypikpak.net', 'user.mypikpak.net', 'api-drive.mypikpak.com', 'user.mypikpak.com'], [
      { header: 'Origin', operation: 'remove' },
      { header: 'Referer', operation: 'set', value: 'https://mypikpak.com/' },
    ]),
  ];
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: rules.map((r) => r.id),
      addRules: rules,
    });
  } catch (e) {
    // 环境不允许移除 Origin 时降级为仅设置 Referer
    console.warn('[网盘快存] 完整请求头规则设置失败，尝试降级', e);
    try {
      const fallback = rules.map((r) => ({
        ...r,
        action: {
          type: 'modifyHeaders',
          requestHeaders: r.action.requestHeaders.filter((h) => h.operation !== 'remove'),
        },
      }));
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: rules.map((r) => r.id),
        addRules: fallback,
      });
    } catch (e2) {
      console.error('[网盘快存] 请求头改写规则设置失败', e2);
    }
  }
}
setupHeaderRules();

// 解析链接；消息中显式携带的 pwd（面板的提取码输入框）优先于链接文本中解析出的
function parseMsg(msg) {
  const parsed = globalThis.NSParser.parseLink(msg.text);
  if (parsed && msg.pwd && String(msg.pwd).trim()) {
    parsed.pwd = String(msg.pwd).trim();
    parsed.url = globalThis.NSParser.canonicalUrl(parsed, parsed.pwd);
  }
  return parsed;
}

async function route(msg, sender) {
  if (!msg || !msg.type) return { ok: false, message: '空消息' };

  switch (msg.type) {
    case 'checkLogin': {
      const [b, q, p] = await Promise.all([
        baidu.checkLogin().catch((e) => ({ ok: false, message: e.message })),
        quark.checkLogin().catch((e) => ({ ok: false, message: e.message })),
        pikpak.checkLogin().catch((e) => ({ ok: false, message: e.message })),
      ]);
      return { ok: true, baidu: b, quark: q, pikpak: p };
    }

    case 'validateLink': {
      const parsed = parseMsg(msg);
      if (!parsed) return { ok: false, message: '未识别到支持的网盘链接' };
      const api = APIS[parsed.platform];
      if (!api) return { ok: false, message: LOCAL_ONLY_PLATFORM_MESSAGE };
      const r = await api.validate(parsed);
      return { ...r, platform: parsed.platform, pwd: parsed.pwd, url: parsed.url };
    }

    case 'saveLink': {
      const parsed = parseMsg(msg);
      if (!parsed) return { ok: false, message: '未识别到支持的网盘链接' };
      const api = APIS[parsed.platform];
      if (!api) return { ok: false, message: LOCAL_ONLY_PLATFORM_MESSAGE };
      if (!msg.dirPath) return { ok: false, message: '缺少保存路径' };
      const r = await api.saveOne(parsed, msg.dirPath);
      return { ok: true, ...r, platform: parsed.platform, url: parsed.url };
    }

    case 'openLogin': {
      const url = LOGIN_URLS[msg.platform] || LOGIN_URLS.baidu;
      await chrome.tabs.create({ url });
      return { ok: true };
    }

    case 'clearAuth': {
      if (msg.platform !== 'pikpak') {
        return { ok: false, message: '该平台不支持清除扩展登录态' };
      }
      await APIS.pikpak.clearAuth('user_cleared');
      return { ok: true };
    }

    case 'tokenSync': {
      const snapshot = msg.snapshot;
      const api = snapshot && APIS[snapshot.platform];
      if (!snapshot || snapshot.schemaVersion !== 2 || !api || typeof api.saveAuthSnapshot !== 'function') {
        return { ok: false, message: '登录态格式无效' };
      }
      if (!globalThis.NSAuthSession.isAllowedSyncSender(snapshot.platform, sender && sender.url)) {
        return { ok: false, message: '来源页面不可信，已拒绝同步登录态' };
      }
      await api.saveAuthSnapshot(snapshot);
      return { ok: true };
    }

    case 'tokenSyncIssue': {
      const api = APIS[msg.platform];
      if (!api || typeof api.saveAuthIssue !== 'function') return { ok: false, message: '未知平台' };
      if (!globalThis.NSAuthSession.isAllowedSyncSender(msg.platform, sender && sender.url)) {
        return { ok: false, message: '来源页面不可信，已拒绝同步诊断' };
      }
      await api.saveAuthIssue(msg.issue || {});
      return { ok: true };
    }

    default:
      return { ok: false, message: `未知消息类型：${msg.type}` };
  }
}
