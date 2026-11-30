import test from 'node:test';
import assert from 'node:assert/strict';
import '../lib/panel-domains.js';

const rules = globalThis.NSPanelDomains; // 与设置页、网页脚本使用同一个解析器。

test('域名规则去重，忽略大小写和末尾根点，并与浏览器的国际化域名一致', () => {
  assert.deepEqual(rules.parse(' EXAMPLE.com.\r\nexample.com\n\n*.例子.测试\n127.0.0.1\n[::1]'),
    ['example.com', '*.xn--fsqu00a.xn--0zwm56d', '127.0.0.1', '[::1]']);
  assert.deepEqual(rules.parse(' \n '), []);
});

test('完整域名与子域名通配都按标签边界匹配，不允许前后伪装', () => {
  for (const [hostname, patterns, expected] of [
    ['EXAMPLE.COM.', ['example.com'], true], ['news.example.com', ['example.com'], false],
    ['example.com', ['*.example.com'], false], ['a.b.example.com', ['*.example.com'], true],
    ['badexample.com', ['*.example.com'], false], ['example.com.evil.test', ['example.com', '*.example.com'], false],
    ['localhost', [], false], ['localhost', ['localhost'], true], ['[::1]', ['[::1]'], true],
    ['127.0.0.1', ['127.0.0.1'], true], ['a.example.com', ['*'], false],
    ['example.com', null, false], ['www.例子.测试', rules.parse('*.例子.测试'), true],
  ]) assert.equal(rules.matches(hostname, patterns), expected, hostname + ' / ' + patterns);
});

test('一次保存不能跳过错误行，也不能把路径、全站通配或短格式 IP 扩大成域名', () => {
  for (const bad of ['*', '*.com', 'ex*.example.com', 'a..b', 'https://example.com/a',
    'example.com:8080', 'name@example.com', 'example.com/a', 'good.com%2eevil.com', '*.127.0.0.1', '127.1']) {
    assert.throws(() => rules.parse('valid.example\n' + bad), /第 2 行/, bad);
  }
});
