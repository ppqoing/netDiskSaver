import test from 'node:test';
import assert from 'node:assert/strict';
const model = await import('../batch/model.js').catch(() => ({})); // 在实现前断言缺失接口，随后执行真实模型。
const tabs = [{ id: 1, windowId: 7, url: 'https://example.test/a', title: '资源' }, { id: 2, windowId: 7, url: 'https://example.test/b', title: '资源' }]; // 稳定来源。

function make() {
  assert.equal(typeof model.createBatch, 'function');
  return model.createBatch({ id: 'batch-1', windowId: 7, tabs, createdAt: '2026-10-29T00:00:00Z', settings: {} });
}
function add(batch, index, pwd = 'abcd', url = 'https://pan.baidu.com/s/1Example') {
  return model.addExtraction(batch, batch.pages[index].id, { url: tabs[index].url, title: '资源', links: [{ url, pwd, platform: 'baidu' }], magnets: [], archivePwd: 'zip' });
}

test('同分享去重但保留全部来源，密码冲突进入待确认', () => {
  const original = make();
  const batch = add(add(original, 0), 1, 'efgh');
  assert.equal(original.resources.length, 0);
  assert.equal(batch.resources.length, 1);
  assert.equal(batch.resources[0].sources.length, 2);
  assert.equal(batch.resources[0].status, 'needs_attention');
  assert.deepEqual(batch.resources[0].passwordCandidates, ['abcd', 'efgh']);
  const renamed = model.editResource(batch, batch.resources[0].id, { name: '新名称' }, batch.resources[0].version);
  assert.equal(renamed.resources[0].status, 'needs_attention');
  const confirmed = model.editResource(renamed, renamed.resources[0].id, { pwd: 'efgh' }, renamed.resources[0].version);
  assert.equal(confirmed.resources[0].status, 'pending_validation');
});

test('十六进制和 Base32 的同一磁力去重，额外下载参数不影响身份', () => {
  let batch = make();
  batch = model.addExtraction(batch, batch.pages[0].id, { url: tabs[0].url, title: '磁力', links: [], magnets: [
    'magnet:?xt=urn:btih:0000000000000000000000000000000000000000&dn=one',
    'magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&dn=two',
  ] });
  assert.equal(batch.resources.length, 1);
  assert.equal(batch.resources[0].mode, 'local');
});

test('未知大小不作为零值宣称完整，总量保持大整数精度', () => {
  let batch = add(add(make(), 0), 1, 'abcd', 'https://pan.baidu.com/s/1Other');
  batch.resources[0].size = { bytes: '9007199254740993', status: 'complete', unknownCount: 0, reason: '' };
  const summary = model.summarize(batch);
  assert.equal(summary.size.all.bytes, '9007199254740993');
  assert.equal(summary.resources.unknownSize, 1);
  assert.equal(summary.size.all.status, 'partial');
});

test('编辑版本冲突拒绝覆盖，密码修改使旧校验失效', () => {
  const batch = add(make(), 0);
  const row = batch.resources[0];
  row.status = 'ready'; row.size = { bytes: '10', status: 'complete', unknownCount: 0 }; row.resourceName = '上次查询名称';
  assert.throws(() => model.editResource(batch, row.id, { pwd: 'new1' }, row.version + 1), /版本|更新/);
  const edited = model.editResource(batch, row.id, { pwd: 'new1' }, row.version);
  assert.equal(edited.resources[0].status, 'pending_validation');
  assert.equal(edited.resources[0].size.status, 'unknown');
  assert.equal(edited.resources[0].resourceName, '');
  assert.equal(edited.resources[0].archivePwd, 'zip');
  row.status = 'saving';
  assert.throws(() => model.editResource(batch, row.id, { name: 'new' }, row.version), /执行|保存/);
});

test('同日同名资源共用无编号目录，不能注入上级路径', () => {
  const batch = add(add(make(), 0), 1, 'abcd', 'https://pan.baidu.com/s/1Other');
  const [a, b] = batch.resources;
  assert.equal(a.dirPath,b.dirPath);
  const edited = model.editResource(batch, a.id, { name: '../危险/资源' }, a.version);
  assert.equal(edited.resources[0].dirPath.includes('..'), false);
  assert.match(edited.resources[0].dirPath,/^\/网盘快存\/\d{4}-\d\d-\d\d\/危险 资源$/);
});

test('重启不重放云端写入或文件追加，浏览器重启暂停运行', () => {
  const batch = add(make(), 0);
  batch.status = 'running'; batch.resources[0].status = 'saving'; batch.resources[0].fileStatus = 'writing';
  const recovered = model.recoverBatch(batch, { browserRestart: true });
  assert.equal(recovered.status, 'paused');
  assert.equal(recovered.resources[0].status, 'needs_attention');
  assert.equal(recovered.resources[0].cloudSubmissionUncertain, true);
  assert.equal(recovered.resources[0].fileStatus, 'unknown');
});

test('重启不会留下云端核验中的忙碌状态，未知提交受保护', () => {
  const batch = add(make(), 0); const row = batch.resources[0];
  row.status = 'pending_confirmation'; row.chunks = []; row.saveVerification = { runId: 'r', status: 'checking' };
  const recovered = model.recoverBatch(batch);
  assert.equal(recovered.resources[0].status, 'needs_attention');
  assert.equal(recovered.resources[0].saveVerification.status, 'unconfirmed');
  assert.equal(recovered.resources[0].cloudSubmissionUncertain, true);
  assert.equal(model.hasSubmitted(recovered.resources[0]), true);
});

test('只有链接提取码或处理方式变化才清除旧的云端核验证据', () => {
  const batch = add(make(), 0); const row = batch.resources[0];
  row.saveVerification = { runId: 'r', status: 'confirmed' };
  const renamed = model.editResource(batch, row.id, { name: '新备注' }, row.version);
  assert.deepEqual(renamed.resources[0].saveVerification, { runId: 'r', status: 'confirmed' });
  const changed = model.editResource(renamed, row.id, { pwd: 'abcd' }, renamed.resources[0].version);
  assert.equal(changed.resources[0].saveVerification, null);
});

test('清空提取码同步移除链接中的旧密码，未加载页优先记录待导航地址', () => {
  const batch = add(make(), 0); const row = batch.resources[0];
  const edited = model.editResource(batch, row.id, { pwd: '' }, row.version);
  assert.equal(NSParser.parseLink(edited.resources[0].url).pwd || '', '');
  const pending = model.createBatch({ windowId: 1, tabs: [{ id: 2, url: 'about:blank', pendingUrl: 'https://example.test/a', status: 'loading' }], settings: { concurrency: 2.5 } });
  assert.equal(pending.pages[0].url, 'https://example.test/a'); assert.equal(pending.pages[0].status, 'queued'); assert.equal(pending.settings.concurrency, 2);
});

test('后台休眠仅把未决购买标为待核对，不暂停整批或重置其他页面', () => {
  for (const state of ['preparing', 'submitted']) {
    const batch = make(); batch.status = 'running';
    Object.assign(batch.pages[0], { status: 'purchasing', purchase: { state, token: '原请求' } });
    const recovered = model.recoverBatch(batch);
    assert.equal(recovered.status, 'running');
    assert.equal(recovered.pages[0].status, 'needs_attention');
    assert.equal(recovered.pages[0].purchase.state, 'unknown');
    assert.equal(recovered.pages[0].purchase.token, '原请求');
    assert.equal(recovered.pages[1].status, 'queued');
    assert.equal(batch.pages[0].purchase.state, state);
  }
});

test('购买恢复保留手动暂停和停止意图，浏览器重启仍暂停', () => {
  for (const [status, expected] of [['pausing', 'paused'], ['paused', 'paused'], ['stopping', 'stopped'], ['stopped', 'stopped']]) {
    const batch = make(); batch.status = status;
    Object.assign(batch.pages[0], { status: 'purchasing', purchase: { state: 'submitted' } });
    // 旧后台已离开，暂停或停止无需等待已经消失的在途操作。
    assert.equal(model.recoverBatch(batch).status, expected);
  }
  const batch = make(); batch.status = 'running';
  Object.assign(batch.pages[0], { status: 'purchasing', purchase: { state: 'submitted' } });
  assert.equal(model.recoverBatch(batch, { browserRestart: true }).status, 'paused');
});

test('购买明确成功仅恢复正文只读提取，明确失败不降级为未知', () => {
  for (const state of ['done', 'failed']) {
    const batch = make(); batch.status = 'running';
    Object.assign(batch.pages[0], { status: 'purchasing', purchase: { state, token: '确认回报' } });
    const recovered = model.recoverBatch(batch);
    assert.equal(recovered.pages[0].purchase.state, state);
    assert.equal(recovered.pages[0].status, state === 'done' ? 'queued' : 'needs_attention');
    assert.equal(recovered.status, 'running');
  }
});
