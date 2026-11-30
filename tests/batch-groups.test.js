import test from 'node:test';
import assert from 'node:assert/strict';
import * as model from '../batch/model.js';
const groups = await import('../batch/resource-groups.js').catch(() => ({})); // RED 阶段接口缺失由明确断言报告。

// 相同标题、不同来源以及重复标签，覆盖按标题误归组的问题。
function fixture() {
  return model.createBatch({ windowId: 7, createdAt: '2026-10-30T00:00:00Z', tabs: [
    { id: 1, url: 'https://forum.test/a', title: '同名资源' },
    { id: 2, url: 'https://forum.test/b', title: '同名资源' },
    { id: 3, url: 'https://forum.test/a#reply', title: '同名资源' },
  ] });
}
// 只构造提取边界输入，合并、去重和目录生成均执行正式模型。
function extracted(batch, index = 0, links = ['https://pan.baidu.com/s/1One', 'https://pan.quark.cn/s/two']) {
  const page = batch.pages[index];
  return model.addExtraction(batch, page.id, { url: page.url, title: page.title, archivePwd: 'zip1', links: links.map((url) => ({ url, pwd: 'abcd' })) });
}

test('同页链接共用目录，同名不同网页不合组，重复标签不拆组', () => {
  const batch = extracted(extracted(fixture()), 1, ['https://pan.baidu.com/s/1Other']);
  assert.equal(batch.resources[0].dirPath, batch.resources[1].dirPath);
  assert.equal(batch.groups.length, 2);
  assert.equal(batch.groups[0].pageIds.length, 2);
  assert.equal(batch.resources[0].dirPath, batch.resources[2].dirPath);
});

test('共用信息原子更新，不覆盖各链接提取码和处理方式', () => {
  assert.equal(typeof model.editGroup, 'function');
  let batch = extracted(fixture());
  batch = model.editResource(batch, batch.resources[1].id, { pwd: 'efgh', mode: 'local' }, 0);
  const group = batch.groups[0];
  batch = model.editGroup(batch, group.id, { name: '统一名称', archivePwd: 'zip2', dirPath: '/收藏/共同目录' }, group.version);
  assert.ok(batch.resources.every((row) => row.name === '统一名称' && row.archivePwd === 'zip2' && row.dirPath === '/收藏/共同目录'));
  assert.deepEqual(batch.resources.map((row) => [row.pwd, row.mode]), [['abcd', 'cloud'], ['efgh', 'local']]);
  batch = extracted(batch);
  assert.equal(batch.groups[0].name, '统一名称');
  assert.equal(batch.groups[0].archivePwd, 'zip2');
  assert.equal(batch.resources[0].dirPath, '/收藏/共同目录');
});

test('新增继承网页信息，移除后重扫不复活，显式新增可以恢复', () => {
  assert.equal(typeof groups.addResource, 'function');
  let batch = extracted(fixture());
  let group = batch.groups[0];
  batch = groups.addResource(batch, group.id, { url: 'https://mypikpak.com/s/third', pwd: '7777', mode: 'local' }, group.version);
  let row = batch.resources.at(-1);
  assert.equal(row.name, group.name); assert.equal(row.dirPath, group.dirPath); assert.equal(row.archivePwd, 'zip1');
  assert.equal(row.pwd, '7777'); assert.equal(row.mode, 'local');
  const original = batch.resources[0];
  batch = groups.removeResource(batch, original.id, original.version, group.id);
  batch = extracted(batch);
  assert.equal(batch.resources.some((item) => item.key === original.key), false);
  group = batch.groups[0];
  batch = groups.addResource(batch, group.id, { url: original.url, pwd: 'xy12' }, group.version);
  assert.equal(batch.resources.find((item) => item.key === original.key).pwd, 'xy12');
});

test('跨网页重复链接在两组可见，只保留一项任务，移除一处保留另一来源', () => {
  assert.equal(typeof groups.groupResources, 'function');
  let batch = extracted(extracted(fixture(), 0, ['https://pan.baidu.com/s/1One']), 1, ['https://pan.baidu.com/s/1One']);
  assert.equal(batch.resources.length, 1);
  assert.equal(groups.groupResources(batch, batch.groups[0].id).length, 1);
  assert.equal(groups.groupResources(batch, batch.groups[1].id).length, 1);
  batch = groups.removeResource(batch, batch.resources[0].id, batch.resources[0].version, batch.groups[0].id);
  assert.equal(batch.resources.length, 1);
  assert.equal(batch.resources[0].groupId, batch.groups[1].id);
  assert.equal(groups.groupResources(batch, batch.groups[0].id).length, 0);
  assert.equal(batch.resources[0].sources.length, 1);
});

test('已提交目录不能被组编辑改变，旧批次补分组不改历史参数', () => {
  assert.equal(typeof model.normalizeBatch, 'function');
  const old = extracted(fixture());
  delete old.groups; old.schemaVersion = 1;
  for (const row of old.resources) delete row.groupId;
  old.resources[1].dirPath = '/旧的已提交目录';
  old.resources[1].chunks = [{ operationId: 'one-submit', parameters: { dirPath: '/旧的已提交目录' } }];
  old.resources[1].status = 'cloud_saved';
  const batch = model.normalizeBatch(old);
  assert.equal(batch.resources[1].dirPath, '/旧的已提交目录');
  assert.deepEqual(batch.resources[1].chunks, old.resources[1].chunks);
  assert.throws(() => model.editGroup(batch, batch.groups[0].id, { dirPath: '/覆盖' }, batch.groups[0].version), /提交|完成|保存/);
  assert.throws(() => groups.removeResource(batch, batch.resources[1].id, batch.resources[1].version, batch.groups[0].id), /提交|完成|保存/);
  const renamed = model.editGroup(batch, batch.groups[0].id, { name: '备注更新' }, batch.groups[0].version);
  assert.equal(renamed.resources[1].dirPath, '/旧的已提交目录');
  assert.equal(renamed.resources[1].status, 'cloud_saved');
});

test('共用编辑拒绝旧版本与在途资源，链接编辑清除旧校验而不重建共享目录', () => {
  assert.equal(typeof model.editGroup, 'function');
  let batch = extracted(fixture()); const group = batch.groups[0];
  assert.throws(() => model.editGroup(batch, group.id, { name: '冲突' }, group.version + 1), /更新|版本/);
  batch.resources[0].fileStatus = 'writing';
  assert.throws(() => model.editGroup(batch, group.id, { archivePwd: '修改' }, group.version), /写入|执行/);
  batch.resources[0].fileStatus = 'none';
  batch = model.editGroup(batch, group.id, { dirPath: '/共同目录' }, group.version);
  const row = batch.resources[0]; row.validation = { status: 'valid' }; row.size = { bytes: '100', status: 'complete' };
  batch = model.editResource(batch, row.id, { url: 'https://pan.baidu.com/s/1Changed?pwd=9876' }, row.version);
  assert.equal(batch.resources[0].validation, null); assert.equal(batch.resources[0].size.status, 'unknown');
  assert.equal(batch.resources[0].pwd, '9876'); assert.equal(batch.resources[0].dirPath, '/共同目录');
});

test('重扫补出的共用解压密码同步已有链接，旧草稿版本失效', () => {
  let batch = fixture(); const page = batch.pages[0];
  batch = model.addExtraction(batch, page.id, { url: page.url, archivePwd: '', links: [{ url: 'https://pan.baidu.com/s/1One' }] });
  const before = batch.resources[0].version, groupVersion = batch.groups[0].version;
  batch = model.addExtraction(batch, page.id, { url: page.url, archivePwd: 'zip2', links: [{ url: 'https://pan.baidu.com/s/1One' }, { url: 'https://pan.quark.cn/s/new' }] });
  assert.deepEqual(batch.resources.map((row) => row.archivePwd), ['zip2', 'zip2']);
  assert.equal(batch.groups[0].archivePwd, 'zip2');
  assert.ok(batch.resources[0].version > before); assert.ok(batch.groups[0].version > groupVersion);
});

test('文件写入中重扫不替换共用密码或写入快照', () => {
  let batch = extracted(fixture(), 0, ['https://pan.baidu.com/s/1One']);
  batch.resources[0].fileStatus = 'writing';
  const page = batch.pages[0];
  batch = model.addExtraction(batch, page.id, { url: page.url, archivePwd: '不应采用', links: [{ url: 'https://pan.quark.cn/s/new' }] });
  assert.equal(batch.groups[0].archivePwd, 'zip1');
  assert.deepEqual(batch.resources.map((row) => row.archivePwd), ['zip1', 'zip1']);
});

test('旧批次仅编辑链接提取码保留其实际目录，显式共用编辑才统一', () => {
  let batch = extracted(fixture()); delete batch.groups; batch.schemaVersion = 1;
  for (const row of batch.resources) delete row.groupId;
  batch.resources[0].dirPath = '/one'; batch.resources[1].dirPath = '/two';
  const row = batch.resources[1];
  batch = model.editResource(batch, row.id, { pwd: 'new1' }, row.version);
  assert.equal(batch.resources[1].dirPath, '/two');
  batch = model.editGroup(batch, batch.groups[0].id, { dirPath: '/统一' }, batch.groups[0].version);
  assert.deepEqual(batch.resources.map((item) => item.dirPath), ['/统一', '/统一']);
});
