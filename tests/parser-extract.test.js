import test from 'node:test';
import assert from 'node:assert/strict';

await import('../lib/parser.js');
const { extractLinks, extractMagnetLinks, extractResPwd, parseLink, unwrapLink } = globalThis.NSParser;

test('extractMagnetLinks: 保留参数、去重并截断尾部隐藏字符', () => {
  // 磁力夹具覆盖正文重复、跟踪器参数和论坛尾部不可见字符。
  const link = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=example.zip&tr=https%3A%2F%2Ftracker.example%2Fannounce';
  assert.deepEqual(extractMagnetLinks(`【${link}】\n${link}\u200b干扰文字`), [link]);
});

test('extractMagnetLinks: 支持 Base32、BTMH 以及参数在 xt 前面的链接', () => {
  // 合法的磁力标识分别为 Base32 BTIH 和 SHA-256 BTMH。
  const base32 = 'magnet:?dn=example&xt=urn:btih:ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const btmh = 'magnet:?xt=urn:btmh:12200123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  assert.deepEqual(extractMagnetLinks(`${base32}\n${btmh}`), [base32, btmh]);
});

test('extractMagnetLinks: 忽略不完整磁力和普通文本', () => {
  assert.deepEqual(extractMagnetLinks('magnet:?xt=urn:btih:broken magnet:?dn=no-hash'), []);
  assert.deepEqual(extractMagnetLinks(null), []);
});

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

test('parseLink: PikPak 分享 ID 中的连字符必须完整保留', () => {
  const parsed = parseLink('https://mypikpak.com/s/VP0Demo-PikPak_Item01');
  assert.equal(parsed.shareId, 'VP0Demo-PikPak_Item01');
  assert.equal(parsed.url, 'https://mypikpak.com/s/VP0Demo-PikPak_Item01');
});

test('parseLink: 识别查询串首项为 surl 的百度分享链接', () => {
  const parsed = parseLink('https://pan.baidu.com/share/init?surl=baidu-share-id&pwd=b1c2');
  assert.equal(parsed.platform, 'baidu');
  assert.equal(parsed.shortSurl, 'baidu-share-id');
  assert.equal(parsed.pwd, 'b1c2');
});

test('parseLink: 识别 drive.quark.cn 分享链接', () => {
  const parsed = parseLink('https://drive.quark.cn/s/face0ff1ce00');
  assert.equal(parsed.platform, 'quark');
  assert.equal(parsed.pwdId, 'face0ff1ce00');
});

test('parseLink: 识别迅雷链接及查询参数中的提取码', () => {
  const parsed = parseLink('https://pan.xunlei.com/s/VP0Demo-XunLei_Item01?pwd=t9st');
  assert.equal(parsed.platform, 'xunlei');
  assert.equal(parsed.shareId, 'VP0Demo-XunLei_Item01');
  assert.equal(parsed.pwd, 't9st');
  assert.equal(parsed.url, 'https://pan.xunlei.com/s/VP0Demo-XunLei_Item01?pwd=t9st');
});

test('extractResPwd: 保留密码符号但去掉右侧包裹符号', () => {
  assert.equal(extractResPwd('【解压密码：Demo#!】'), 'Demo#!');
});

test('extractResPwd: 不把扩展固定标签识别为密码', () => {
  assert.equal(extractResPwd('资源密码（可选，仅记录到本地）'), '');
  assert.equal(extractResPwd('请输入解压密码后继续'), '');
});
