import test from 'node:test';
import assert from 'node:assert/strict';
import * as baidu from '../api/baidu.js';

// 仅模拟百度目录 GET；创建、分享或转存请求都会使测试失败。
function directoryServer(t, reply) {
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const request = new URL(url); // 检查域名、接口和登录态传递方式。
    assert.equal(request.origin + request.pathname, 'https://pan.baidu.com/api/list');
    assert.equal(opts.method || 'GET', 'GET');
    assert.equal(opts.credentials, 'include');
    const params = request.searchParams; // 按服务端收到的路径和页码构造结果。
    return Response.json(reply(params.get('dir'), Number(params.get('page')), Number(params.get('num'))));
  });
}

test('百度只读枚举包含最后一页及零字节文件，目录不冒用大小', async (t) => {
  directoryServer(t, (dir, page, num) => {
    assert.equal(dir, '/目录 +&');
    if (page === 1) return { errno: 0, list: Array.from({ length: num }, (_, index) => ({
      fs_id: index + 1, server_filename: String(index), path: dir + '/' + index, isdir: 0, size: 0,
    })) };
    assert.equal(page, 2);
    return { errno: 0, list: [{ fs_id: '9007199254740995', server_filename: '子目录', path: dir + '/子目录', isdir: 1, size: 123 }] };
  });
  const entries = await baidu.listSavedDirectory('/目录 +&'); // 只有完整枚举才能拿到第二页目录。
  assert.deepEqual(entries[0], { id: '1', name: '0', kind: 'file', bytes: '0' });
  assert.deepEqual(entries.at(-1), { id: '9007199254740995', name: '子目录', kind: 'folder', bytes: null });
});

test('百度缺失目标通过上级目录确认，空目录仍是空数组', async (t) => {
  directoryServer(t, (dir) => dir === '/不存在' ? { errno: -9 } : { errno: 0, list: [] });
  assert.equal(await baidu.listSavedDirectory('/不存在'), null);
  assert.deepEqual(await baidu.listSavedDirectory('/'), []);
});

test('百度已取消查询不发请求', async (t) => {
  let requests = 0; // 不依赖模拟响应抛错，明确验证无请求。
  directoryServer(t, () => { requests++; return { errno: 0, list: [] }; });
  await assert.rejects(baidu.listSavedDirectory('/', { signal: AbortSignal.abort() }));
  assert.equal(requests, 0);
});

for (const [title, response] of [
  ['登录过期', { errno: -6 }], ['清单缺失', { errno: 0 }], ['缺少状态', { list: [] }],
  ['跨目录条目', { errno: 0, list: [{ fs_id: 9, path: '/别处/x', server_filename: 'x', isdir: 0, size: 1 }] }],
  ['不明类型', { errno: 0, list: [{ fs_id: 9, path: '/目标/x', server_filename: 'x' }] }],
]) {
  test('百度不可确认目录时拒绝返回结果：' + title, async (t) => {
    directoryServer(t, () => response);
    await assert.rejects(baidu.listSavedDirectory('/目标'));
  });
}
