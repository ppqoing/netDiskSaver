// 快存面板显示规则：设置与网页使用同一套域名校验，绝不按网址子串匹配。
(function (global) {
  'use strict';

  // 只接受裸主机名；借助 URL 与浏览器统一国际化域名及 IPv6，再检查标签边界。
  function normalizeHost(value) {
    const raw = value.toLowerCase().replace(/\.$/, '');
    if (!raw || /[\s/?#@%*\\]/u.test(raw) || (raw.includes(':') && !/^\[[\da-f:.]+\]$/i.test(raw))) return '';
    try {
      const host = new URL('http://' + raw).hostname;
      if (host.startsWith('[')) return host;
      if (/^[\d.]+$/.test(host) && raw !== host) return ''; // 拒绝 127.1、八进制等易混淆的 IP 写法。
      return host.length <= 253 && host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) ? host : '';
    } catch { return ''; }
  }

  // 通配只允许出现在开头、按一个或多个完整子域匹配；不能给 IP 或单个后缀加通配。
  function normalizeRule(rule) {
    if (typeof rule !== 'string') return '';
    const wildcard = rule.startsWith('*.');
    const host = normalizeHost(wildcard ? rule.slice(2) : rule);
    if (!host || (wildcard && (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')))) return '';
    return wildcard ? '*.' + host : host;
  }

  // 保存前整份解析；错误标注原始行号，不能部分覆盖之前有效的配置。
  function parse(text) {
    const rules = new Set();
    text.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const rule = normalizeRule(line.trim());
      if (!rule) throw new Error('第 ' + (i + 1) + ' 行域名无效，请填写 example.com 或 *.example.com，不要包含网址、端口或路径。');
      rules.add(rule);
    });
    return [...rules];
  }

  // 未配置、旧版本配置或损坏的规则均不放行；不含路径、端口或查询串。
  function matches(hostname, rules) {
    const host = normalizeHost(hostname);
    return Boolean(host && Array.isArray(rules) && rules.some(value => {
      const rule = normalizeRule(value);
      return rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : rule === host;
    }));
  }

  global.NSPanelDomains = { parse, matches };
})(globalThis);
