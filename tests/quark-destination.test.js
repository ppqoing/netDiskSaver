import test from 'node:test';
import assert from 'node:assert/strict';
import * as quark from '../api/quark.js';

// 只为个人网盘列目录接口提供响应，任何写入、分享接口或下载都会失败。
function serve(t, lookup) {
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin + url.pathname, 'https://drive.quark.cn/1/clouddrive/file/sort');
    assert.equal(options.method || 'GET', 'GET');
    assert.equal(options.credentials, 'include');
    const body = lookup(url.searchParams.get('pdir_fid'), Number(url.searchParams.get('_page')));
    return Response.json(body);
  });
}

// 构造与夸克个人盘相同的分页清单；总数可与单页长度不同。
function page(list, total = list.length) {
  return { code: 0, data: { list }, metadata: { _total: total } };
}

const folder = { fid: 'd1', file_name: '目录', dir: true }; // 根目录中的样本子目录。
const file = { fid: 'f1', file_name: '影片', dir: false, size: '9007199254740993' }; // 精确字节数超过 JS 安全整数。

test('夸克沿真实目录逐级定位，短页仍须读齐总数，且不进入子目录统计', async (t) => {
  serve(t, (id, number) => {
    if (id === '0') return page([folder]);
    assert.equal(id, 'd1');
    return number === 1 ? page([file], 2) : page([{ ...folder, fid: 'd2' }], 2);
  });
  assert.deepEqual(await quark.listSavedDirectory('/目录'), [
    { id: 'f1', name: '影片', kind: 'file', bytes: '9007199254740993' },
    { id: 'd2', name: '目录', kind: 'folder', bytes: null },
  ]);
});

test('夸克只有完整父目录没有目标名称时返回 null', async (t) => {
  serve(t, () => page([]));
  assert.equal(await quark.listSavedDirectory('/目录'), null);
  assert.deepEqual(await quark.listSavedDirectory('/'), []);
});

test('夸克不能用不完整分页、歧义名称、普通文件或接口错误推断目录缺失', async (t) => {
  for (const body of [
    page([], 1), page([folder, folder]), page([folder, { ...folder, fid: 'd2' }]),
    page([{ ...file, file_name: '目录' }]), page([{ ...file, dir: undefined }]),
    { code: 0, data: {} }, { code: 0, data: { list: [] } }, { code: 401 },
    page([], 100001),
  ]) {
    serve(t, () => body);
    await assert.rejects(quark.listSavedDirectory('/目录'));
    t.mock.restoreAll();
  }
});

test('夸克已取消的核验不访问个人盘', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('取消后不发请求'));
  await assert.rejects(quark.listSavedDirectory('/', { signal: AbortSignal.abort() }));
  assert.equal(fetch.mock.callCount(), 0);
});
