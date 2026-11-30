import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSnapshot } from './helpers/platform-mock.js';
await import('../lib/auth-session.js');

// 仅替代网络与凭据边界，真正执行三个适配器；任何未声明请求立即失败。
async function fixture(t, platform, { count = 205, lost = false } = {}) {
  const requests = []; // 保存所有实际请求以检查分页、提交次数和回执。
  const auth = makeSnapshot('pikpak'); // 隔离测试登录快照。
  t.mock.method(globalThis, 'fetch', async (address, options = {}) => {
    const url = new URL(address); // 真实适配器构造的 URL。
    requests.push({ url, options });
    const items = Array.from({ length: count }, (_, i) => ({ id: String(i + 1), fs_id: i + 1, fid: String(i + 1),
      size: '10', file_name: '文件' + i, server_filename: '文件' + i, name: '文件' + i, kind: 'drive#file', share_fid_token: 'test' }));
    let body; // 当前路由模拟响应，结构与各适配器输入一致。
    if (url.pathname === '/share/verify') body = { errno: 0 };
    else if (url.pathname === '/share/list') {
      const page = Number(url.searchParams.get('page') || 1);
      body = { errno: 0, share_id: 11, uk: 22, list: items.slice((page - 1) * 100, page * 100) };
    } else if (url.pathname.endsWith('/sharepage/token')) body = { code: 0, data: { stoken: 'test' } };
    else if (url.pathname.endsWith('/sharepage/detail')) {
      const page = Number(url.searchParams.get('_page') || 1);
      body = { code: 0, metadata: { _total: count }, data: { list: items.slice((page - 1) * 100, page * 100) } };
    } else if (url.pathname === '/drive/v1/share') body = { share_status: 'OK', pass_code_token: 'test' };
    else if (url.pathname === '/drive/v1/share/detail') {
      const offset = Number(url.searchParams.get('page_token') || 0);
      body = { share_status: 'OK', files: items.slice(offset, offset + 100), next_page_token: offset + 100 < count ? String(offset + 100) : '' };
    } else if (url.pathname === '/api/gettemplatevariable') body = { result: { bdstoken: 'test' } };
    else if (url.pathname === '/api/create') body = { errno: 0, path: new URLSearchParams(options.body).get('path') };
    else if (url.pathname.endsWith('/file/info/path_list')) body = { code: 0, data: [{ file_path: '/目标', fid: 'target' }] };
    else if (url.pathname === '/drive/v1/files' && (!options.method || options.method === 'GET')) body = { files: [{ id: 'target', name: '目标', kind: 'drive#folder' }] };
    else if (['/share/transfer', '/1/clouddrive/share/sharepage/save', '/drive/v1/share:batch_save'].includes(url.pathname)) {
      if (lost) throw new Error('提交之后连接中断');
      body = platform === 'baidu' ? { errno: 0, task_id: 'task-1' } : platform === 'quark' ? { code: 0, data: { task_id: 'task-1' } } : {};
    } else if (url.pathname === '/share/taskquery') body = { errno: 0, status: 'success', list: [{ to: '/目标/文件' }] };
    else if (url.pathname === '/1/clouddrive/task') body = { code: 0, data: { status: 2, save_as: { save_as_top_fids: ['saved'] } } };
    else throw new Error('未声明路由：' + url.pathname);
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const previous = globalThis.chrome; // 恢复隔离全局，不能影响其他测试。
  globalThis.chrome = { cookies: { async get() { return { value: 'test' }; } }, storage: { local: {
    async get() { return { pikpak: { auth } }; }, async set() {},
  } } };
  t.after(() => { globalThis.chrome = previous; });
  const api = await import('../api/' + platform + '.js?batch=' + Math.random());
  return { api, requests, parsed: { platform, shortSurl: 'test', pwdId: 'test', shareId: 'test', pwd: 'abcd' } };
}

for (const platform of ['baidu', 'quark', 'pikpak']) {
  test(platform + '：读取完整分页和精确大小，不仅取前 100 项', async (t) => {
    const { api, parsed } = await fixture(t, platform);
    assert.equal(typeof api.inspectShare, 'function');
    const result = await api.inspectShare(parsed);
    assert.equal(result.entries.length, 205);
    assert.equal(result.inventoryComplete, true);
    assert.equal(result.size.bytes, '2050');
    assert.equal(result.size.status, 'complete');
  });

  test(platform + '：转存提交丢失响应时返回待确认，不重复提交', async (t) => {
    const { api, parsed, requests } = await fixture(t, platform, { count: 1, lost: true });
    assert.equal(typeof api.saveChunk, 'function');
    const { inspectionKey } = platform === 'pikpak' ? await api.inspectShare(parsed) : {};
    const result = await api.saveChunk(parsed, { inspectionKey, entryIds: ['1'], dirPath: '/目标', operationId: 'op-1' }, async () => {});
    assert.equal(result.status, 'pending');
    assert.equal(result.retrySafe, false);
    assert.equal(requests.filter(({ url }) => /transfer$|sharepage\/save$|share:batch_save$/.test(url.pathname)).length, 1);
  });

  test(platform + '：保存回执不含凭据，确认只查询不重新提交', async (t) => {
    const { api, parsed, requests } = await fixture(t, platform, { count: 1 });
    assert.equal(typeof api.saveChunk, 'function');
    let receipt; // 捕获业务回执，验证先落盘再继续查询的边界。
    const { inspectionKey } = platform === 'pikpak' ? await api.inspectShare(parsed) : {};
    const result = await api.saveChunk(parsed, { inspectionKey, entryIds: ['1'], dirPath: '/目标', operationId: 'op-1' }, async (value) => { receipt = value; });
    assert.ok(receipt);
    assert.equal(/stoken|bdstoken|pass_code_token|accessToken/.test(JSON.stringify(receipt)), false);
    const confirmed = await api.confirmChunk(parsed, receipt);
    assert.equal(confirmed.status, platform === 'pikpak' ? 'pending' : 'confirmed');
    assert.equal(result.retrySafe, false);
    assert.equal(requests.filter(({ url }) => /transfer$|sharepage\/save$|share:batch_save$/.test(url.pathname)).length, 1);
  });
}
