import test from 'node:test';
import assert from 'node:assert/strict';

// 在网络边界提供响应，执行真实转存代码，不访问账号或创建真实目录。
async function loadBaiduSave(t, transfer, tasks = [], files = [{ fs_id: 101, server_filename: '资源.zip' }], createDirectory) {
  const requests = []; // 记录业务请求，核对任务查询和创建目录的时机。
  const originalChrome = globalThis.chrome; // 测试结束恢复全局浏览器环境。
  globalThis.chrome = { cookies: { async get() { return { value: 'test-sekey' }; } } };
  t.after(() => { globalThis.chrome = originalChrome; });
  // 跳过轮询间隔，仍按真实状态序列执行，不遗留后台计时器。
  t.mock.method(globalThis, 'setTimeout', (callback) => { queueMicrotask(callback); return 0; });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const request = { url: new URL(url), options }; // 结构化请求用于边界断言。
    requests.push(request);
    let body; // 各接口返回的最小业务响应。
    switch (request.url.pathname) {
      case '/share/verify': body = { errno: 0 }; break;
      case '/share/list': body = { errno: 0, share_id: 11, uk: 22, list: files }; break;
      case '/api/gettemplatevariable': body = { errno: 0, result: { bdstoken: 'test-token' } }; break;
      case '/api/create': {
        const form = new URLSearchParams(options.body); // 按实际提交路径模拟目录创建结果。
        body = createDirectory ? createDirectory(form) : { errno: 0, path: form.get('path'), isdir: 1 };
        break;
      }
      case '/share/transfer': body = transfer; break;
      case '/share/taskquery':
        assert.equal(request.url.searchParams.get('taskid'), 'task-123');
        assert.equal(request.url.searchParams.get('shareid'), '11');
        assert.equal(request.url.searchParams.get('from'), '22');
        body = tasks.length > 1 ? tasks.shift() : tasks[0];
        if (body instanceof Error) throw body;
        break;
      default: assert.fail(`意外请求：${request.url.pathname}`);
    }
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const api = await import(`../api/baidu.js?save-test=${Date.now()}-${Math.random()}`);
  return { api, requests };
}

// 分享及保存路径均为虚构数据，不涉及实际用户文件。
const parsed = { shortSurl: 'test-share', pwd: 'abcd' };

test('百度重复保存复用原目录，不产生自动改名的空目录副本', async (t) => {
  const directories = new Set(); // 模拟网盘中的目录，记录创建请求的真实副作用。
  const target = '/网盘快存/2026-09-08/测试资源'; // 两次保存共用同一个目标目录。
  const { api, requests } = await loadBaiduSave(t, {
    errno: 0, extra: { list: [{ from: '/资源.zip', to: `${target}/资源.zip` }] },
  }, [], undefined, (form) => {
    let path = form.get('path'); // 未禁止重命名时，模拟同名目录生成日期后缀副本。
    if (directories.has(path)) {
      if (form.get('rtype') === '0') return { errno: -8 };
      path += '_20260908_003810';
    }
    directories.add(path);
    return { errno: 0, path, isdir: 1 };
  });
  assert.deepEqual(await api.saveOne(parsed, target), { count: 1 });
  assert.deepEqual(await api.saveOne(parsed, target), { count: 1 });
  assert.deepEqual([...directories], ['/网盘快存', '/网盘快存/2026-09-08', '/网盘快存/2026-09-08/测试资源']);
  assert.deepEqual(requests.filter((request) => request.url.pathname === '/share/transfer')
    .map((request) => new URLSearchParams(request.options.body).get('path')), [target, target]);
});

test('百度返回自动改名后的目录时应停止转存并说明路径不一致', async (t) => {
  const { api, requests } = await loadBaiduSave(t, {
    errno: 0, extra: { list: [{ to: '/网盘快存/资源.zip' }] },
  }, [], undefined, () => ({ errno: 0, path: '/网盘快存_20260908_003810', isdir: 1 }));
  await assert.rejects(api.saveOne(parsed, '/网盘快存'), /目录.*不一致/);
  assert.equal(requests.some((request) => request.url.pathname === '/share/transfer'), false);
});

test('百度创建目录未返回路径时不能继续转存', async (t) => {
  const { api, requests } = await loadBaiduSave(t, {
    errno: 0, extra: { list: [{ to: '/目标/资源.zip' }] },
  }, [], undefined, () => ({ errno: 0 }));
  await assert.rejects(api.saveOne(parsed, '/目标'), /目录.*不一致/);
  assert.equal(requests.some((request) => request.url.pathname === '/share/transfer'), false);
});

test('百度创建目录失败时应停止且保留服务端错误', async (t) => {
  const { api, requests } = await loadBaiduSave(t, { errno: 0 }, [], undefined,
    () => ({ errno: -7, err_msg: '无权创建目录' }));
  await assert.rejects(api.saveOne(parsed, '/目标'), /无权创建目录/);
  assert.equal(requests.some((request) => request.url.pathname === '/share/transfer'), false);
});

test('百度异步转存必须等待任务成功后才返回保存数量', async (t) => {
  const { api, requests } = await loadBaiduSave(t, { errno: 0, task_id: 'task-123' }, [
    { errno: 0, task_errno: 0, status: 'pending' },
    { errno: 0, task_errno: 0, status: 'running' },
    { errno: 0, task_errno: 0, status: 'success', list: [{ from: '/资源.zip', to: '/目标/资源.zip' }] },
  ]);
  assert.deepEqual(await api.saveOne(parsed, '/目标'), { count: 1 });
  assert.equal(requests.filter((request) => request.url.pathname === '/share/taskquery').length, 3);
});

test('百度任务随后失败时不能把提交成功当作转存成功', async (t) => {
  const { api } = await loadBaiduSave(t, { errno: 0, task_id: 'task-123' }, [
    { errno: 0, task_errno: -32, status: 'failed', show_msg: '空间不足' },
  ]);
  await assert.rejects(api.saveOne(parsed, '/目标'), /空间不足/);
});

test('百度同步响应未返回实际文件时不能显示成功', async (t) => {
  const { api } = await loadBaiduSave(t, { errno: 0, task_id: 0, extra: { list: [] } });
  await assert.rejects(api.saveOne(parsed, '/目标'), /未.*文件|文件.*为空/);
});

test('百度同步转存按实际返回文件数确认完成', async (t) => {
  const { api, requests } = await loadBaiduSave(t, {
    errno: 0, task_id: 0, extra: { list: [{ from: '/资源.zip', to: '/目标/资源.zip' }] },
  });
  assert.deepEqual(await api.saveOne(parsed, '/目标'), { count: 1 });
  assert.equal(requests.some((request) => request.url.pathname === '/share/taskquery'), false);
});

test('百度分享缺失文件 ID 时应在创建目录前停止', async (t) => {
  const { api, requests } = await loadBaiduSave(t, { errno: 0 }, [], [{ server_filename: '资源.zip' }]);
  await assert.rejects(api.saveOne(parsed, '/目标'), /文件.*ID/);
  assert.equal(requests.some((request) => request.url.pathname === '/api/create'), false);
});

test('百度任务长时间未完成应返回待确认状态且不再次提交', async (t) => {
  const { api, requests } = await loadBaiduSave(t, { errno: 0, task_id: 'task-123' }, [
    { errno: 0, task_errno: 0, status: 'pending' },
  ]);
  const result = await api.saveOne(parsed, '/目标');
  assert.equal(result.ok, false);
  assert.equal(result.pending, true);
  assert.equal(result.taskId, 'task-123');
  assert.equal(requests.filter((request) => request.url.pathname === '/share/transfer').length, 1);
});

test('百度任务查询网络异常应保留任务 ID 并报告待确认', async (t) => {
  const { api } = await loadBaiduSave(t, { errno: 0, task_id: 'task-123' }, [new Error('网络中断')]);
  const result = await api.saveOne(parsed, '/目标');
  assert.equal(result.pending, true);
  assert.equal(result.taskId, 'task-123');
  assert.match(result.message, /网络中断/);
});

test('百度同步成功回执保存经过校验的目标路径证据', async (t) => {
  const { api } = await loadBaiduSave(t, {
    errno: 0, task_id: 0, extra: { list: [{ from: '/资源.zip', to: '/目标/资源.zip' }] },
  });
  let receipt;
  const result = await api.saveChunk(parsed, { entryIds: ['101'], dirPath: '/目标' }, async (value) => { receipt = value; });
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(receipt.syncEvidence, { version: 1, targetPaths: ['/目标/资源.zip'], count: 1 });
});
