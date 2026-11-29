import test from 'node:test';
import assert from 'node:assert/strict';

// 只模拟只读任务查询，确保“校验网盘保存结果”不会重新发起转存写请求。
async function load(platform, t, response) {
  const requests = [];
  const previousChrome = globalThis.chrome;
  globalThis.chrome = platform === 'baidu'
    ? { cookies: { async get() { return { value: 'test-sekey' }; } } }
    : platform === 'pikpak'
      ? { storage: { local: { async get() { return {}; }, async set() {} } } }
      : {};
  t.after(() => { globalThis.chrome = previousChrome; });
  t.mock.method(globalThis, 'fetch', async (address) => {
    const url = new URL(address);
    requests.push(url.pathname);
    let body;
    if (platform === 'baidu' && url.pathname === '/api/gettemplatevariable') body = { errno: 0, result: { bdstoken: 'test-token' } };
    else if (platform === 'baidu' && url.pathname === '/share/taskquery') body = response;
    else if (platform === 'quark' && url.pathname === '/1/clouddrive/task') body = response;
    else throw new Error('只读核验出现未声明请求：' + url.pathname);
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const api = await import(`../api/${platform}.js?save-verification=${platform}-${Date.now()}-${Math.random()}`);
  return { api, requests };
}

test('百度只读核验仅在任务成功且返回完整目标清单时确认', async (t) => {
  const { api, requests } = await load('baidu', t, {
    errno: 0, status: 'success', list: [{ to: '/目标/资源.zip' }],
  });
  const result = await api.confirmChunk({ platform: 'baidu' }, {
    platform: 'baidu', taskId: 'task-1', shareId: 'share-1', ownerId: 'owner-1',
    expectedIds: ['source-1'], destination: { path: '/目标' },
  });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.confirmedCount, 1);
  assert.equal(requests.includes('/share/transfer'), false);
  assert.deepEqual(requests.filter((path) => path === '/share/taskquery'), ['/share/taskquery']);
});

test('夸克只读核验不把任务接受或数量不完整当作已保存', async (t) => {
  const { api, requests } = await load('quark', t, {
    code: 0, data: { status: 2, save_as: { save_as_top_fids: [] } },
  });
  const result = await api.confirmChunk({ platform: 'quark' }, {
    platform: 'quark', taskId: 'task-2', shareId: 'share-2', expectedIds: ['source-1'],
    destination: { path: '/目标' },
  });
  assert.equal(result.status, 'pending');
  assert.match(result.message, /完整确认/);
  assert.equal(requests.includes('/1/clouddrive/share/sharepage/save'), false);
  assert.deepEqual(requests.filter((path) => path === '/1/clouddrive/task'), ['/1/clouddrive/task']);
});

test('PikPak 没有可信完成回执时明确待人工核对且不发网络请求', async (t) => {
  const { api, requests } = await load('pikpak', t, {});
  const result = await api.confirmChunk({ platform: 'pikpak' }, {
    platform: 'pikpak', taskId: '', shareId: 'share-3', expectedIds: ['source-1'],
    destination: { path: '/目标' },
  });
  assert.equal(result.status, 'pending');
  assert.match(result.message, /尚无可靠完成回执|核对目标目录/);
  assert.deepEqual(requests, []);
});

test('没有任务 ID 的百度回执不能在核验按钮中被误报为成功', async (t) => {
  const { api, requests } = await load('baidu', t, {});
  const result = await api.confirmChunk({ platform: 'baidu' }, {
    platform: 'baidu', taskId: '', expectedIds: ['source-1'], destination: { path: '/目标' },
  });
  assert.equal(result.status, 'pending');
  assert.match(result.message, /无可查询回执/);
  assert.deepEqual(requests, []);
});

test('百度核验拒绝目录本身、别处路径和重复目标项', async (t) => {
  const cases = [
    { expectedIds: ['source-1'], list: [{ to: '/目标' }] },
    { expectedIds: ['source-1'], list: [{ to: '/其他/资源.zip' }] },
    { expectedIds: ['source-1', 'source-2'], list: [{ to: '/目标/资源.zip' }, { to: '/目标/资源.zip' }] },
  ];
  for (const item of cases) {
    const { api } = await load('baidu', t, { errno: 0, status: 'success', list: item.list });
    const result = await api.confirmChunk({ platform: 'baidu' }, {
      platform: 'baidu', taskId: 'task-invalid', shareId: 'share-1', ownerId: 'owner-1',
      expectedIds: item.expectedIds, destination: { path: '/目标' },
    });
    assert.equal(result.status, 'pending');
  }
});

test('夸克无效或重复 fid 清单不能确认完成', async (t) => {
  for (const fids of [[], [''], [null], ['fid-1', 'fid-1']]) {
    const { api } = await load('quark', t, { code: 0, data: { status: 2, save_as: { save_as_top_fids: fids } } });
    const result = await api.confirmChunk({ platform: 'quark' }, {
      platform: 'quark', taskId: 'task-invalid', shareId: 'share-2', expectedIds: ['source-1', 'source-2'],
      destination: { path: '/目标' },
    });
    assert.equal(result.status, 'pending');
  }
});
