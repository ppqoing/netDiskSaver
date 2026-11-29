// 共享解析工具：链接识别、提取码提取、快捷键匹配、日期格式化
// 在 content script 中作为普通脚本加载（全局 NSParser）；
// 在 background（module service worker）中通过 import 副作用方式加载。
(function (global) {
  'use strict';

  // 百度：/s/1xxxx 形式；短链 surl 为去掉前导 "1" 的部分（verify/list 接口使用短链）
  const BAIDU_S_RE = /https?:\/\/(?:pan|yun)\.baidu\.com\/s\/1([\w-]+)/i;
  // 百度：/share/init?surl=xxxx 形式（此形式 surl 本身不含前导 1）
  const BAIDU_INIT_RE = /https?:\/\/(?:pan|yun)\.baidu\.com\/share\/init\?(?:[^\s#]*&)?surl=([\w-]+)/i;
  // 夸克分享页同时存在 pan 与 drive 两种官方域名，分享 ID 允许连字符。
  const QUARK_RE = /https?:\/\/(?:pan|drive)\.quark\.cn\/s\/([\w-]+)/i;
  // PikPak 与迅雷分享 ID 均可能包含连字符，不能使用仅匹配 \w 的规则。
  const PIKPAK_RE = /https?:\/\/mypikpak\.com\/s\/([\w-]+)((?:\/[\w-]+)*)/i; // 官方目录段是不透明的标识，不能截掉或当文件 ID。
  const XUNLEI_RE = /https?:\/\/pan\.xunlei\.com\/s\/([\w-]+)/i;
  // 批量扫描只匹配各平台分享路径，查询参数中的提取码由 parseLink 单独解析。
  const ANY_LINK_RE = /https?:\/\/(?:(?:pan|yun)\.baidu\.com\/(?:s\/1[\w-]+|share\/init\?[^\s]*surl=[\w-]+)|(?:pan|drive)\.quark\.cn\/s\/[\w-]+|mypikpak\.com\/s\/[\w-]+(?:\/[\w-]+)*|pan\.xunlei\.com\/s\/[\w-]+)/gi;
  const PWD_QUERY_RE = /[?&]pwd=([A-Za-z0-9]{4})/i;
  const PWD_TEXT_RE = /(?:提取码|提取密码|访问密码|pwd)[：:\s]*([A-Za-z0-9]{4})/i;
  // 资源密码（解压码等，仅记录到本地文件）
  // 标签与密码之间必须有冒号、空白或“为/是”，避免把“资源密码（可选）”识别成固定密码。
  const RESPWD_TEXT_RE = /(?:解压码|解压密码|压缩包密码|压缩密码|资源密码)(?:[：:]\s*|[为是]\s*|\s+)([^\s，。；;、]{1,32})/;
  const RESPWD_SKIP = new Set(['无', '没有', '无密码', '暂无']);
  // 磁力链接在空白、排版符号及不可见字符处结束，保留 dn/tr 等查询参数。
  const MAGNET_RE = /magnet:\?[^\s<>"'\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff，。；、【】（）]+/gi;
  // BTIH 支持十六进制和 Base32；BTMH 支持常见 SHA-256 多重哈希格式。
  const MAGNET_HASH_RE = /^urn:(?:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})|btmh:1220[a-f0-9]{64})$/i;

  // 提取可用磁力链接并按完整链接去重；无有效 xt 标识的片段不进入暂存框。
  function extractMagnetLinks(text) {
    const links = new Set(); // 保持页面出现顺序，避免文本和锚点重复追加。
    for (const match of String(text || '').match(MAGNET_RE) || []) {
      const link = match.replace(/[)\].,;!]+$/, '').replace(/^magnet:/i, 'magnet:');
      const identifiers = new URL(link).searchParams.getAll('xt');
      if (identifiers.some((value) => MAGNET_HASH_RE.test(value))) links.add(link);
    }
    return [...links];
  }

  function extractPwd(text) {
    const q = text.match(PWD_QUERY_RE);
    if (q) return q[1];
    const t = text.match(PWD_TEXT_RE);
    return t ? t[1] : '';
  }

  // 解析单段文本，返回 { platform, shortSurl?|pwdId?|shareId?, pwd, url } 或 null
  function parseLink(text) {
    if (!text) return null;
    const s = String(text).trim();
    if (!s) return null;

    let m = s.match(BAIDU_S_RE);
    if (m) {
      const pwd = extractPwd(s);
      return {
        platform: 'baidu',
        shortSurl: m[1],
        pwd,
        url: `https://pan.baidu.com/s/1${m[1]}${pwd ? `?pwd=${pwd}` : ''}`,
      };
    }
    m = s.match(BAIDU_INIT_RE);
    if (m) {
      const pwd = extractPwd(s);
      return {
        platform: 'baidu',
        shortSurl: m[1],
        pwd,
        url: `https://pan.baidu.com/s/1${m[1]}${pwd ? `?pwd=${pwd}` : ''}`,
      };
    }
    m = s.match(QUARK_RE);
    if (m) {
      const pwd = extractPwd(s);
      return {
        platform: 'quark',
        pwdId: m[1],
        pwd,
        url: `https://pan.quark.cn/s/${m[1]}${pwd ? `?pwd=${pwd}` : ''}`,
      };
    }
    m = s.match(PIKPAK_RE);
    if (m) {
      const pwd = extractPwd(s);
      const folderPath = m[2].slice(1); // 与分享号共同构成本地记录和批次的身份。
      return {
        platform: 'pikpak',
        shareId: m[1],
        ...(folderPath && {folderPath}),
        pwd,
        url: 'https://mypikpak.com/s/'+m[1]+m[2],
      };
    }
    m = s.match(XUNLEI_RE);
    if (m) {
      const pwd = extractPwd(s);
      return {
        platform: 'xunlei',
        shareId: m[1],
        pwd,
        url: `https://pan.xunlei.com/s/${m[1]}${pwd ? `?pwd=${pwd}` : ''}`,
      };
    }
    return null;
  }

  // 显式输入的资源必须本身指向官方分享；不能把其他协议或查询参数中嵌套的网址误作网盘。
  function parseExplicit(value) {
    const text=String(value || '').trim();
    try {
      const u=new URL(text);
      if(!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
      const sharePath=u.hostname==='mypikpak.com'?/^\/s\/[\w-]{1,256}(?:\/[\w-]{1,256}){0,32}\/?$/:/^\/s\/[\w-]+\/?$/;
      if(!sharePath.test(u.pathname) && u.pathname!=='/share/init') return null;
      const p=parseLink(u.origin+u.pathname+(u.pathname==='/share/init'?'?surl='+encodeURIComponent(u.searchParams.get('surl') || ''):''));
      if(!p || new URL(p.url).hostname!==({'yun.baidu.com':'pan.baidu.com','drive.quark.cn':'pan.quark.cn'}[u.hostname] || u.hostname)) return null;
      return {...p,pwd:extractPwd(text)};
    } catch { return null; }
  }

  // 从多行/长文本中拆出所有含支持平台链接的片段（用于一次粘贴多条链接）
  function splitLinks(text) {
    if (!text) return [];
    const lines = String(text).split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && parseLink(trimmed)) out.push(trimmed);
    }
    if (out.length) return out;
    // 单行多链接的兜底：逐个匹配
    const matches = String(text).match(ANY_LINK_RE);
    return matches ? matches.map((x) => x.trim()) : [];
  }

  // 从可能是跳转包装的 href 中还原网盘链接（论坛常见 out.php?url=... 形式）：
  // 直接匹配 → URL 解码（至多两层）→ query 参数 base64 解码；均失败返回 null
  function unwrapLink(href) {
    if (!href) return null;
    let p = parseLink(href);
    if (p) return p;
    let s = String(href);
    for (let i = 0; i < 2; i++) {
      let d;
      try {
        d = decodeURIComponent(s);
      } catch (e) {
        break;
      }
      if (d === s) break;
      s = d;
      p = parseLink(s);
      if (p) return p;
    }
    const b64 = s.match(/[?&][^=]{1,12}=([A-Za-z0-9+/=_-]{16,})/);
    if (b64) {
      try {
        let t = b64[1].replace(/-/g, '+').replace(/_/g, '/');
        while (t.length % 4) t += '=';
        p = parseLink(atob(t));
        if (p) return p;
      } catch (e) {
        /* 非 base64 参数 */
      }
    }
    return null;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  // 本地日期 YYYY-MM-DD（保存目录用）
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  // 本地时间 YYYY-MM-DD HH:mm:ss（映射文件记录用）
  function nowStr() {
    const d = new Date();
    return `${todayStr()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  // 清理不能出现在网盘目录名中的字符
  function sanitizeDirName(name) {
    return String(name || '')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim();
  }

  function formatCombo(combo) {
    if (!combo || !combo.key) return '未设置';
    const parts = [];
    if (combo.ctrl) parts.push('Ctrl');
    if (combo.alt) parts.push('Alt');
    if (combo.shift) parts.push('Shift');
    if (combo.meta) parts.push('Meta');
    parts.push(combo.key.length === 1 ? combo.key.toUpperCase() : combo.key);
    return parts.join('+');
  }

  function matchCombo(e, combo) {
    if (!combo || !combo.key || !e.key) return false;
    if (e.key.toLowerCase() !== String(combo.key).toLowerCase()) return false;
    return (
      e.ctrlKey === !!combo.ctrl &&
      e.altKey === !!combo.alt &&
      e.shiftKey === !!combo.shift &&
      e.metaKey === !!combo.meta
    );
  }

  // 由解析结果生成规范链接；pwd 传字符串覆盖提取码，传空串则生成不带提取码的链接
  function canonicalUrl(p, pwd) {
    if (!p) return '';
    const code = pwd !== undefined ? String(pwd) : p.pwd || '';
    if (p.platform === 'baidu') {
      return `https://pan.baidu.com/s/1${p.shortSurl}${code ? `?pwd=${code}` : ''}`;
    }
    if (p.platform === 'quark') {
      return `https://pan.quark.cn/s/${p.pwdId}${code ? `?pwd=${code}` : ''}`;
    }
    if (p.platform === 'pikpak') {
      return 'https://mypikpak.com/s/'+p.shareId+(p.folderPath?'/'+p.folderPath:'');
    }
    if (p.platform === 'xunlei') {
      return `https://pan.xunlei.com/s/${p.shareId}${code ? `?pwd=${code}` : ''}`;
    }
    return '';
  }

  // 从大段文本（如页面正文）批量提取支持的网盘链接。
  // 提取码取链接所在行及其后两行内、下一个 http(s) 链接之前的最近匹配，避免串到别的链接上；
  // 按规范链接（不含提取码）去重，重复出现时补全先前缺失的提取码。
  function extractLinks(text) {
    if (!text) return [];
    const lines = String(text).split(/\r?\n/);
    const found = [];
    const byKey = new Map();
    for (let i = 0; i < lines.length; i++) {
      const urls = lines[i].match(ANY_LINK_RE);
      if (!urls) continue;
      const ctx = lines.slice(i, i + 3).join('\n');
      for (const url of urls) {
        const start = ctx.indexOf(url);
        if (start < 0) continue;
        let window = ctx.slice(start);
        const cut = window.slice(url.length).search(/https?:\/\//i);
        if (cut >= 0) window = window.slice(0, url.length + cut);
        const p = parseLink(window);
        if (!p) continue;
        const key = canonicalUrl(p, '');
        const prev = byKey.get(key);
        if (prev) {
          if (!prev.pwd && p.pwd) prev.pwd = p.pwd;
        } else {
          const item = { ...p, url: key };
          byKey.set(key, item);
          found.push(item);
        }
      }
    }
    return found;
  }

  // 从文本中找资源密码（解压码/压缩密码等），未找到返回空串
  function extractResPwd(text) {
    if (!text) return '';
    const m = String(text).match(RESPWD_TEXT_RE);
    if (!m) return '';
    // 去除论坛常见的成对包裹符号，同时保留 #、! 等可能属于密码本身的字符。
    const value = m[1]
      .replace(/^[（(\[【《「『<]+/, '')
      .replace(/[）)\]】》」』}>]+$/, '');
    if (!value || RESPWD_SKIP.has(value)) return '';
    return value;
  }

  global.NSParser = {
    parseLink, parseExplicit,
    splitLinks,
    unwrapLink,
    extractLinks,
    extractMagnetLinks,
    extractResPwd,
    canonicalUrl,
    todayStr,
    nowStr,
    sanitizeDirName,
    formatCombo,
    matchCombo,
  };
})(globalThis);
