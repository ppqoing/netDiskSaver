import test from 'node:test';
import assert from 'node:assert/strict';
import {createResourceConfig, matchResourceName} from '../workbench/resource-config.js';

// 只替代浏览器存储；缓存、冲突保护和配置备份均走正式实现。
function fixture() {
  const state = {resourceNames:['春日', 'Cloud'], settings:{rootPath:'/原目录'}, history:['春日']};
  const db = {async get() { return structuredClone(state); }, async set(patch) { Object.assign(state, structuredClone(patch)); }};
  return {config:createResourceConfig(db), other:createResourceConfig(db), state};
}

test('逐条新增、改名、删除会立即进入匹配与备份，不改变历史或其他设置', async () => {
  const {config, state} = fixture();
  assert.deepEqual(await config.names(), ['春日', 'Cloud']);
  assert.equal(typeof config.editName, 'function', '缺少对现有名称库的逐条编辑');
  await config.editName({action:'add', value:'  秋日  '});
  await config.editName({action:'rename', original:'Cloud', value:'CLOUD'});
  await config.editName({action:'remove', original:'春日'});
  const names = await config.names();
  assert.deepEqual(names, ['CLOUD', '秋日']);
  assert.equal(matchResourceName('摄影 秋日 特刊', names), '秋日');
  assert.equal(matchResourceName('春日摄影', names), '');
  assert.deepEqual((await config.exportConfig()).resourceNames, names);
  assert.deepEqual(state.settings, {rootPath:'/原目录'});
  assert.deepEqual(state.history, ['春日']);
});

test('同名或无效修改不覆盖库，改成其他已有名称也不能隐式合并', async () => {
  const {config, state} = fixture();
  assert.equal(typeof config.editName, 'function', '缺少编辑冲突保护');
  for (const value of ['', '——', '未命名资源', 'a\nb', '名'.repeat(201)]) {
    await assert.rejects(config.editName({action:'add', value}), /名称|资源名/);
  }
  await assert.rejects(config.editName({action:'add', value:'ＣｌＯｕＤ'}), /已存在/);
  await assert.rejects(config.editName({action:'rename', original:'春日', value:'cloud'}), /已存在/);
  assert.deepEqual(state.resourceNames, ['春日', 'Cloud']);
});

test('其他窗口新增不会被覆盖；另一处已改名时，旧编辑和删除都不会碰新名称', async () => {
  const {config, other, state} = fixture();
  assert.equal(typeof config.editName, 'function', '缺少按原名称校验的修改');
  await config.names();
  await other.remember(['后来保存的名称']);
  await config.editName({action:'rename', original:'春日', value:'初春'});
  await other.editName({action:'rename', original:'Cloud', value:'cloud'});
  for (const action of ['rename', 'remove']) {
    await assert.rejects(config.editName({action, original:'Cloud', value:'过时名称'}), /已.*(更改|变更|修改|删除)/);
  }
  assert.deepEqual(state.resourceNames, ['初春', 'cloud', '后来保存的名称']);
});
