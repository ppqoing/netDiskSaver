import test from 'node:test';
import assert from 'node:assert/strict';
import { duplicateReason, findDuplicate } from '../matching.js';

// 生成已完成加载的浏览器标签页，覆盖每个测试需要改变的属性。
function page(id, url, title, extra = {}) {
  return { id, url, title, status: 'complete', incognito: false, ...extra };
}

test('网址相同但标题不同时仍判定重复', () => {
  assert.equal(duplicateReason(page(2, 'https://example.com/a', '新标题'),
    page(1, 'https://example.com/a', '旧标题')), 'url');
});

test('标题相同但网址不同时仍判定重复，忽略标题首尾空白', () => {
  assert.equal(duplicateReason(page(2, 'https://b.example/a', ' 文章 '),
    page(1, 'https://a.example/b', '文章')), 'title');
});

test('两个条件都相同返回完整匹配原因，都不同返回空', () => {
  assert.equal(duplicateReason(page(2, 'https://example.com/', '首页'),
    page(1, 'https://example.com/', '首页')), 'both');
  assert.equal(duplicateReason(page(2, 'https://example.com/a', '甲'),
    page(1, 'https://example.com/b', '乙')), null);
});

test('参数、锚点和标题大小写保留精确比较语义', () => {
  // 每组只改变网址或标题中的有效内容，防止过度归一化导致误报。
  for (const url of ['https://example.com/?q=2', 'https://example.com/?q=1#part']) {
    assert.equal(duplicateReason(page(2, url, 'Article'),
      page(1, 'https://example.com/?q=1', 'article')), null);
  }
});

test('空标题、加载中的暂时标题以及空白或内部页面不会误报', () => {
  assert.equal(duplicateReason(page(2, 'https://example.com/a', ' '),
    page(1, 'https://example.com/b', '')), null);
  assert.equal(duplicateReason(page(2, 'https://example.com/a', '加载中', { status: 'loading' }),
    page(1, 'https://example.com/b', '加载中')), null);
  // 内部页面不参与，即使浏览器给出了相同的默认标题。
  for (const url of ['about:blank', 'edge://newtab/', 'chrome://newtab/', 'chrome-extension://abc/a.html']) {
    assert.equal(duplicateReason(page(2, url, '新标签页'), page(1, url, '新标签页')), null);
  }
});

test('支持本地文件，隔离无痕窗口且不把自身视为重复', () => {
  assert.equal(duplicateReason(page(2, 'file:///C:/demo.html', '示例'),
    page(1, 'file:///C:/demo.html', '示例')), 'both');
  assert.equal(duplicateReason(page(2, 'https://example.com/', '首页', { incognito: true }),
    page(1, 'https://example.com/', '首页')), null);
  assert.equal(duplicateReason(page(1, 'https://example.com/', '首页'),
    page(1, 'https://example.com/', '首页')), null);
});

test('选择先创建的页面，不依赖标签页编号或当前排列', () => {
  // 编号和创建顺序特意相反，防止错误使用编号大小判断先后。
  const tabs = [page(3, 'https://example.com/', '首页'),
    page(99, 'https://example.com/', '首页'), page(40, 'https://example.com/', '首页')];
  const records = { 3: { order: 3 }, 99: { order: 1 }, 40: { order: 2 } };
  assert.deepEqual(findDuplicate(tabs[2], tabs, records), { tab: tabs[1], reason: 'both' });
  assert.equal(findDuplicate(tabs[1], tabs, records), null);
});

test('休眠或未加载的已有标签仍使用浏览器保存的标题匹配', () => {
  // 已有工作区标签无需激活；新标签仍需取得实际标题，避免比较“加载中”。
  for (const oldState of [{ status: 'unloaded' }, { status: 'loading', discarded: true }]) {
    assert.equal(duplicateReason(page(2, 'https://example.com/new', '文章'),
      page(1, 'https://example.com/saved', '文章', oldState)), 'title');
  }
});

test('尚未载入的网址可通过 pendingUrl 与已有页面匹配', () => {
  assert.equal(duplicateReason(page(2, '', '', { status: 'loading', pendingUrl: 'https://example.com/a' }),
    page(1, 'https://example.com/a', '文章', { discarded: true, status: 'unloaded' })), 'url');
});
