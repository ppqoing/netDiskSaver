import test from 'node:test';
import assert from 'node:assert/strict';

await import('../lib/parser.js');
const { extractLinks, extractResPwd, unwrapLink } = globalThis.NSParser;

test('unwrapLink: 直接网盘链接', () => {
  const p = unwrapLink('https://pan.quark.cn/s/71e3aabbccdd');
  assert.equal(p.platform, 'quark');
  assert.equal(p.pwdId, '71e3aabbccdd');
});

test('unwrapLink: URL 编码的跳转包装', () => {
  const wrapped = `https://xsijishe.ink/out.php?url=${encodeURIComponent('https://pan.quark.cn/s/71e3aabbccdd')}`;
  const p = unwrapLink(wrapped);
  assert.equal(p.platform, 'quark');
  assert.equal(p.pwdId, '71e3aabbccdd');
});

test('unwrapLink: 双层 URL 编码', () => {
  const once = encodeURIComponent('https://pan.quark.cn/s/71e3aabbccdd?pwd=ab12');
  const p = unwrapLink(`https://example.com/go?u=${encodeURIComponent(once)}`);
  assert.equal(p.platform, 'quark');
  assert.equal(p.pwd, 'ab12');
});

test('unwrapLink: base64 包装的跳转参数', () => {
  const wrapped = `https://xsijishe.ink/out.php?url=${btoa('https://pan.quark.cn/s/71e3aabbccdd')}`;
  const p = unwrapLink(wrapped);
  assert.equal(p.platform, 'quark');
  assert.equal(p.pwdId, '71e3aabbccdd');
});

test('unwrapLink: 非网盘链接返回 null', () => {
  assert.equal(unwrapLink('https://example.com/page'), null);
  assert.equal(unwrapLink('javascript:void(0)'), null);
  assert.equal(unwrapLink(''), null);
  assert.equal(unwrapLink(null), null);
});

test('extractLinks: 提取码在同一行', () => {
  const r = extractLinks('资源自取 https://pan.quark.cn/s/71e3aabbccdd 提取码：ab12');
  assert.equal(r.length, 1);
  assert.equal(r[0].platform, 'quark');
  assert.equal(r[0].url, 'https://pan.quark.cn/s/71e3aabbccdd');
  assert.equal(r[0].pwd, 'ab12');
});

test('extractLinks: 提取码在链接下一行', () => {
  const r = extractLinks('https://pan.quark.cn/s/71e3aabbccdd\n提取码：ab12');
  assert.equal(r.length, 1);
  assert.equal(r[0].pwd, 'ab12');
});

test('extractLinks: 两个夸克链接各自的提取码互不串行', () => {
  const text = [
    '链接: https://pan.quark.cn/s/71e3aabbccdd 提取码：ab12',
    '备用: https://pan.quark.cn/s/82f4bbccddee',
    '提取码：cd34',
  ].join('\n');
  const r = extractLinks(text);
  assert.equal(r.length, 2);
  assert.equal(r[0].url, 'https://pan.quark.cn/s/71e3aabbccdd');
  assert.equal(r[0].pwd, 'ab12');
  assert.equal(r[1].url, 'https://pan.quark.cn/s/82f4bbccddee');
  assert.equal(r[1].pwd, 'cd34');
});

test('extractLinks: 同一行两个链接按下一个链接截断上下文', () => {
  const r = extractLinks('https://pan.quark.cn/s/aaa111 提取码：aa11 https://pan.quark.cn/s/bbb222 提取码：bb22');
  assert.equal(r.length, 2);
  assert.equal(r[0].pwd, 'aa11');
  assert.equal(r[1].pwd, 'bb22');
});

test('extractLinks: ?pwd= 形式的百度链接', () => {
  const r = extractLinks('https://pan.baidu.com/s/1abcdefg?pwd=zx98 抓紧保存');
  assert.equal(r.length, 1);
  assert.equal(r[0].platform, 'baidu');
  assert.equal(r[0].url, 'https://pan.baidu.com/s/1abcdefg');
  assert.equal(r[0].pwd, 'zx98');
});

test('extractLinks: 重复链接去重，后出现的提取码补全先前缺失', () => {
  const r = extractLinks('https://pan.quark.cn/s/71e3aabbccdd\n其他说明\nhttps://pan.quark.cn/s/71e3aabbccdd 提取码：ab12');
  assert.equal(r.length, 1);
  assert.equal(r[0].pwd, 'ab12');
});

test('extractLinks: 不支持平台的链接及相邻提取码被忽略', () => {
  const r = extractLinks('磁力 https://example.com/file 提取码：abcd\nhttps://mypikpak.com/s/xyz789');
  assert.equal(r.length, 1);
  assert.equal(r[0].platform, 'pikpak');
  assert.equal(r[0].pwd, '');
});

test('extractLinks: 空输入与非链接文本返回空数组', () => {
  assert.deepEqual(extractLinks(''), []);
  assert.deepEqual(extractLinks(null), []);
  assert.deepEqual(extractLinks('本帖仅文字，没有任何链接'), []);
});

test('extractResPwd: 常见写法与排除项', () => {
  assert.equal(extractResPwd('解压码：xyz789'), 'xyz789');
  assert.equal(extractResPwd('压缩包密码: abc@123'), 'abc@123');
  assert.equal(extractResPwd('解压密码 abc123，记得保存'), 'abc123');
  assert.equal(extractResPwd('解压码：无'), '');
  assert.equal(extractResPwd('没有密码信息'), '');
  assert.equal(extractResPwd(null), '');
});
