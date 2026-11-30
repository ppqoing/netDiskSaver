import test from 'node:test';
import assert from 'node:assert/strict';
import '../lib/auth-session.js';
import * as api from '../api/pikpak.js';
import { installPlatformMock, makeSnapshot } from './helpers/platform-mock.js';

// 模拟真实的只读目录接口；拒绝非列表请求，不访问网络或个人账号。
function fixture(pages, auth = makeSnapshot('pikpak')) {
  const { storage } = installPlatformMock('pikpak', auth);
  const calls = []; // 记录发出的父目录和游标，验证未跳过祖先目录的后续页。
  globalThis.fetch = async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(options.method, 'GET');
    assert.equal(endpoint.pathname, '/drive/v1/files');
    calls.push([endpoint.searchParams.get('parent_id'), endpoint.searchParams.get('page_token')]);
    const page = pages.shift();
    assert.notEqual(page, undefined, '不应发出额外请求');
    return Response.json(typeof page === 'function' ? page(storage) : page);
  };
  return calls;
}

// 提供规范元数据；未知大小不冒充零字节。
const folder = (id, name) => ({ id, name, kind: 'drive#folder' });
const file = (id, name, size) => ({ id, name, size, kind: 'drive#file' });

test('PikPak 严格读完祖先和目标目录分页，保留精确大小', async () => {
  const calls = fixture([
    { files: [folder('b', '其他')], next_page_token: 'p1' },
    { files: [folder('d', '归档')] },
    { files: [file('a', '视频', '9007199254740993')], next_page_token: 'p2' },
    { files: [folder('c', '子目录'), file('z', '未知大小')] },
  ]);
  assert.deepEqual(await api.listSavedDirectory('/归档'), [
    { id: 'a', name: '视频', kind: 'file', bytes: '9007199254740993' },
    { id: 'c', name: '子目录', kind: 'folder', bytes: null },
    { id: 'z', name: '未知大小', kind: 'file', bytes: null },
  ]);
  assert.deepEqual(calls, [['', null], ['', 'p1'], ['d', null], ['d', 'p2']]);
});

test('PikPak 仅在完整清单证实目录缺失时返回 null', async () => {
  fixture([{ files: [] }]);
  assert.equal(await api.listSavedDirectory('/不存在'), null);
  fixture([{ files: [] }]);
  assert.deepEqual(await api.listSavedDirectory('/'), []);
});

test('PikPak 拒绝歧义、错误类型、分页截断、重复 ID 或响应期间切换账号', async () => {
  for (const pages of [
    [{ files: [folder('a', '目录'), folder('b', '目录')] }],
    [{ files: [file('a', '目录', 0)] }],
    [{}], [{ files: [{ id: 'a', kind: 'other', name: '目录' }] }],
    [{ files: [], next_page_token: false }],
    [{ files: Array.from({ length: 500 }, (_, i) => folder(String(i), 'd' + i)) }],
    [{ files: [folder('a', '其他')], next_page_token: 'x' }, { files: [folder('a', '其他')] }],
    [storage => { storage.pikpak.accountEpoch = '另一个会话'; return { files: [] }; }],
  ]) {
    fixture(pages);
    await assert.rejects(() => api.listSavedDirectory('/目录'));
  }
});

test('其他父目录、回收站和未到达的文件均不能充当保存成功的证据',async()=>{
  for(const extra of [{parent_id:'别处'},{trashed:true},{phase:'PHASE_TYPE_PENDING'}]){
    fixture([{files:[{...file('a','对应资源','7'),...extra}]}]);
    await assert.rejects(()=>api.listSavedDirectory('/'),/父目录|清单|回收站/);
  }
});

test('PikPak 未登录、归属键不匹配或已取消时不读取目录', async () => {
  for (const [auth, options] of [
    [null, {}], [makeSnapshot('pikpak'), { inspectionKey: '错误归属' }],
    [makeSnapshot('pikpak'), { signal: AbortSignal.abort() }],
  ]) {
    const calls = fixture([], auth);
    await assert.rejects(() => api.listSavedDirectory('/', options));
    assert.equal(calls.length, 0);
  }
});
