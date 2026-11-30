import test from 'node:test';
import assert from 'node:assert/strict';
import {createBatch, addExtraction, editGroup, editResource, targetPath} from '../batch/model.js';
import {addResource} from '../batch/resource-groups.js';
import {recordLine} from '../batch/file-records.js';
import {createRecordFiles} from '../workbench/record-files.js';

// 使用实际分组与模型，固定本地日期，不依赖测试机时区。
const at = day => new Date(2026, 10, day, 12);
function sample(names = []) {
  return createBatch({windowId:1, tabs:[{id:10, url:'https://fixture.test/one', title:'[图集] 摄影合集 春季'}],
    createdAt:at(25).toISOString(), settings:{rootPath:'/收藏'}, names});
}
function extract(batch, names = []) {
  return addExtraction(batch,batch.pages[0].id,{url:batch.pages[0].url,title:batch.pages[0].title,
    links:[{url:'https://pan.baidu.com/s/1Photo'}]},names);
}
test('标题唯一匹配库名，改组名直接派生目录，重扫不覆盖人工名称', () => {
  let batch = extract(sample(['摄影合集']), ['摄影合集']);
  assert.equal(batch.groups[0].name,'摄影合集');
  assert.equal(batch.groups[0].dirPath,'/收藏/2026-11-25/摄影合集');
  batch = editGroup(batch,batch.groups[0].id,{name:'秋季'},batch.groups[0].version,at(26));
  assert.equal(batch.groups[0].dirPath,'/收藏/2026-11-26/秋季');
  batch = extract(batch,['摄影合集']);
  assert.equal(batch.resources[0].name,'秋季');
  assert.equal(targetPath(batch,batch.resources[0],at(27)),'/收藏/2026-11-27/秋季');
});
test('首次保存按执行日锁定组路径，跨日重试与已提交路径不变', async () => {
  const model = await import('../batch/model.js');
  const batch = extract(sample()), row = batch.resources[0];
  assert.equal(typeof model.lockTargetPath,'function','缺少首次保存锁定组日期');
  assert.equal(model.lockTargetPath(batch,row,at(26)),'/收藏/2026-11-26/[图集] 摄影合集 春季');
  assert.equal(targetPath(batch,row,at(27)),row.dirPath);
  row.status = 'cloud_saved';
  const next = editGroup(batch,batch.groups[0].id,{name:'其他名称'},batch.groups[0].version,at(27));
  assert.equal(next.resources[0].dirPath,'/收藏/2026-11-26/[图集] 摄影合集 春季');
});
test('名称库匹配有边界和歧义保护，配置导入合并且不携带身份', async () => {
  const api = await import('../workbench/resource-config.js').catch(()=>({}));
  assert.equal(typeof api.matchResourceName,'function','缺少资源名库匹配');
  assert.equal(api.matchResourceName('【星 海】第 1 辑',['星','星 海']),'星 海');
  assert.equal(api.matchResourceName('BOSSLOVE 2026',['OSS']),'');
  assert.equal(api.matchResourceName('花开 天晴 合集',['花开','天晴']),'');
  const state = {settings:{rootPath:'/初始',token:'secret'},resourceNames:['原名']};
  const storage = {async get(){return structuredClone(state);},async set(patch){Object.assign(state,patch);}};
  const conf = api.createResourceConfig(storage);
  await Promise.all([conf.remember(['星海']),conf.remember(['Cloud','Ｃｌｏｕｄ'])]);
  const portable = await conf.exportConfig();
  assert.deepEqual(portable.resourceNames,['原名','星海','Cloud']);
  assert.ok(!JSON.stringify(portable).includes('secret'));
  await conf.importConfig({...portable,settings:{rootPath:'/导入'},resourceNames:['新名','原名']});
  assert.deepEqual(state.resourceNames,['原名','星海','Cloud','新名']);
  assert.equal(state.settings.token,'secret'); assert.equal(state.settings.rootPath,'/导入');
  await assert.rejects(conf.importConfig({...portable,resourceNames:'坏配置'}));
  assert.equal(state.settings.rootPath,'/导入');
});
test('手工新增任意非空格式，按原文归入其他，绝不冒充已知网盘或磁力', () => {
  let batch = sample(); const groupId = batch.groups[0].id;
  for (const url of ['ed2k://|file|a|1|xx|/','javascript:https://pan.baidu.com/s/1Fake','https://other.example/ref','自定义口令']) {
    batch = addResource(batch,groupId,{url},batch.groups[0].version);
    const row = batch.resources.at(-1);
    assert.equal(row.platform,'other'); assert.equal(row.mode,'local'); assert.equal(row.url,url);
    assert.ok(recordLine(row,'mapping').includes(url)); assert.ok(recordLine(row,'other').includes(url));
  }
  const row = batch.resources[0];
  batch = editResource(batch,row.id,{url:'ipfs://example'},row.version);
  assert.equal(batch.resources[0].url,'ipfs://example');
  assert.throws(()=>addResource(batch,groupId,{url:'  '},batch.groups[0].version));
});
test('已授予的文件选择与重开工作台都不会再次请求读写权限', async () => {
  let chosen, prompts=0;
  const handle={name:'记录.txt',queryPermission:async()=> 'granted',requestPermission:async()=>{prompts++;return 'granted';}};
  const options={handleStore:{getHandle:async()=>chosen,setHandle:async(_k,h)=>{chosen=h;}},environment:{showOpenFilePicker:async()=>[handle]}};
  await createRecordFiles(options).selectFile('mapping',{authorize:true});
  const files=createRecordFiles(options); assert.equal((await files.getState('mapping')).permission,'granted');
  await files.requestPermission('mapping',handle);
  assert.equal(prompts,0);
});
