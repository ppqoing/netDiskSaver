import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, addExtraction, recoverBatch } from '../batch/model.js';
import { createStore } from '../batch/store.js';
import { createBatchRunner } from '../batch/runner.js';
import { createBatchRouter } from '../batch/router.js';
import { createFileWriter } from '../batch/file-writer.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 共用真实调度、路由与持久层，只隔离浏览器和远端网盘。
function groups(lists) {
  let batch = createBatch({id:'本批', windowId:7, settings:{delaySeconds:0}, tabs:lists.map((_, i) => ({id:i+1, url:'https://example.test/post/'+i}))});
  lists.forEach((links, i) => {
    if (links) batch = addExtraction(batch, batch.pages[i].id, {url:batch.pages[i].url, links:links.map(url=>({url}))});
  });
  return batch;
}
const share = name => 'https://pan.baidu.com/s/1' + name; // 每条测试分享有独立的去重键。
const local = name => 'https://pan.xunlei.com/s/' + name;
const sender = {id:'abc',url:'chrome-extension://abc/batch/manager.html',tab:{id:12}};

// 扫描、购买没有测试实现，若错误启动整批，未扫描页面的状态断言也会失败。
async function fixture(batch, providers = {}) {
  const store = createStore(memoryBackend()); await store.putBatch(batch);
  const runner = createBatchRunner({store, scanner:{}, providers});
  const route = createBatchRouter({store, runner, scanner:{snapshotWindow:async()=>batch.pages.map(p=>({id:p.tabId,url:p.url}))}, browser:{runtime:{id:'abc'},tabs:{}}});
  return {store,runner,route,send:msg => route({batchId:batch.id,...msg},sender)};
}
async function completed(store, id) {
  for (let i=0; i<200; i++) {
    const batch = await store.getBatch(id); if (batch.status==='completed') return batch;
    await new Promise(done => setTimeout(done,5));
  }
  assert.fail('未在预期时间内结束');
}

test('手动核对后可再次提交已保存或无回执的分享，不重放未选链接、不丢本地标记', async () => {
  const batch=groups([[share('saved'),share('uncertain'),share('leave'),local('local')],null]);
  for (const row of batch.resources.slice(0,3)) Object.assign(row,{status:'cloud_saved',dirPath:'/已核对',chunks:[{id:'旧分段',status:'confirmed',operationId:'旧提交'}],fileStatus:'written'});
  Object.assign(batch.resources[1],{status:'pending_confirmation',cloudSubmissionUncertain:true,chunks:[{id:'待确认',status:'pending',receipt:{taskid:81}}]});
  const posts=[];
  const {store,send,runner}=await fixture(batch,{baidu:{async inspectShare(){return {ok:true,inventoryComplete:true,maxChunkSize:1,entries:[{id:'新清单'}]};},async saveChunk(link,opts){posts.push(opts);return {status:'confirmed'};}}});
  const groupId=batch.groups[0].id, {choices}=await send({type:'batch.groupSaveChoices',groupId});
  assert.equal(choices.length,4); assert.ok(choices.every(item=>item.confirm));
  assert.equal(choices.find(c=>c.url===local('local')).mode,'local','本地迅雷可以手选转存，不默认改为云端');
  const selected=choices.slice(0,2).map(({id,token})=>({id,token}));
  const request={type:'batch.manualGroupSave',groupId,requestId:'人工核对一',selected};
  await assert.rejects(send(request),/确认/); assert.equal(posts.length,0);
  await send({...request,confirmed:true}); const result=await completed(store,batch.id);
  assert.deepEqual(posts.map(p=>[p.dirPath,p.entryIds]),[['/已核对',['新清单']],['/已核对',['新清单']]]);
  assert.ok(result.resources.slice(0,2).every(r=>r.status==='cloud_saved' && r.fileStatus==='written' && r.chunks[0].operationId !== '旧提交'));
  assert.equal(result.resources[0].previousCloudSave.chunks[0].operationId,'旧提交'); assert.equal(result.resources[1].previousCloudSave.chunks[0].receipt.taskid,81);
  assert.equal(result.resources[2].chunks[0].operationId,'旧提交'); assert.equal(result.resources[3].mode,'local'); assert.equal(result.pages[1].status,'queued');
  await send({...request,confirmed:true}); await runner.tick(); assert.equal(posts.length,2,'重复送达同一点击不能再次转存');
});

test('手动组保存可在其他组执行时排队，双击及正在写入的同一分享不重复提交', async () => {
  const batch=groups([[share('busy')],[share('next')]]), writes=[]; let release, entered;
  const started=new Promise(r=>{entered=r;}), gate=new Promise(r=>{release=r;});
  const {send,store,runner}=await fixture(batch,{baidu:{async inspectShare(){return {ok:true,inventoryComplete:true,maxChunkSize:1,entries:[{id:'x'}]};},async saveChunk(){writes.push(1); if(writes.length===1){entered();await gate;}return {status:'confirmed'};}}});
  async function manual(groupId,requestId) {const {choices}=await send({type:'batch.groupSaveChoices',groupId}); return send({type:'batch.manualGroupSave',groupId,requestId,selected:choices.map(({id,token})=>({id,token})),confirmed:true});}
  try {
    await manual(batch.groups[0].id,'第一组'); await started;
    assert.match((await manual(batch.groups[0].id,'正在写入')).message,/正在|已在/);
    await manual(batch.groups[1].id,'第二组'); await manual(batch.groups[1].id,'重复点击');
    assert.equal(writes.length,1);
  } finally {release();}
  for(let i=0;i<200;i++){const b=await store.getBatch(batch.id);if(b.resources.every(r=>r.status==='cloud_saved'))break;await new Promise(r=>setTimeout(r,5));}
  await runner.tick(); assert.deepEqual((await store.getBatch(batch.id)).resources.map(r=>r.status),['cloud_saved','cloud_saved']);assert.equal(writes.length,2);
});

test('组转存使用最新目录和共享拥有者，只发送本组云端链接一次，不扫描或重放历史提交', async () => {
  const batch = groups([[share('shared'),share('outside')],[share('own'),share('shared'),local('onlyLocal'),share('uncertain'),share('finished')],null]);
  batch.groups[0].dirPath='/共享目录'; batch.groups[1].dirPath='/此组的新目录';
  Object.assign(batch.resources.find(r=>r.url===share('uncertain')), {status:'needs_attention',cloudSubmissionUncertain:true});
  batch.resources.find(r=>r.url===share('finished')).status='cloud_saved';
  const submitted=[]; // 外部适配器只记录真正的分段提交；回执由真实调度器消费。
  const {store,send,runner}=await fixture(batch,{baidu:{
    async inspectShare(){return {ok:true,inventoryComplete:true,maxChunkSize:1,entries:[{id:'x',kind:'file',name:'测试.txt'}]};},
    async saveChunk(parsed, options){submitted.push(options.dirPath); return {status:'confirmed',confirmedCount:1};},
  }});
  const command={type:'batch.command',command:'start',mode:'groupSave',groupId:batch.groups[1].id};
  await send(command);
  const saved=await completed(store,batch.id);
  assert.deepEqual(submitted.sort(),['/共享目录','/此组的新目录'].sort());
  assert.equal(saved.resources.find(r=>r.url===share('outside')).status,'pending_validation');
  assert.equal(saved.resources.find(r=>r.platform==='xunlei').status,'pending_validation');
  assert.equal(saved.pages[2].status,'queued');
  await assert.rejects(send(command), /没有可安全转存/);
  await runner.resume(batch.id); await completed(store,batch.id);
  assert.equal(submitted.length,2);
});

test('手动保存不用等旧自动任务的云端回执退避，完成后接回原批次而不重放', async () => {
  const batch=groups([[share('waiting')],[share('other')]]); batch.mode='auto'; batch.status='waiting';
  for(const row of batch.resources) Object.assign(row,{status:'pending_confirmation',nextCheckAt:Date.now()+180000,chunks:[{id:'旧',operationId:'旧请求',status:'pending',receipt:{taskId:'旧任务'}}]});
  const writes=[]; const {store,send,runner}=await fixture(batch,{baidu:{async inspectShare(){return {ok:true,inventoryComplete:true,maxChunkSize:1,entries:[{id:'新'}]};},async saveChunk(){writes.push(1);return {status:'confirmed'};}}});
  const groupId=batch.groups[0].id, {choices}=await send({type:'batch.groupSaveChoices',groupId});
  await send({type:'batch.manualGroupSave',groupId,requestId:'人工接管等待',selected:choices,confirmed:true});
  for(let i=0;i<100;i++){const b=await store.getBatch(batch.id);if(b.resources[0].status==='cloud_saved' && b.mode==='auto')break;await new Promise(r=>setTimeout(r,5));}
  const saved=await store.getBatch(batch.id); await runner.stop(batch.id);
  assert.equal(saved.resources[0].status,'cloud_saved');assert.equal(saved.mode,'auto');assert.equal(writes.length,1);
  assert.equal(saved.resources[1].chunks[0].receipt.taskId,'旧任务');assert.equal(saved.resources[1].status,'pending_confirmation');
});

test('手动队列遇到改变的目录只提示重新核对；暂停取消未执行的点击', async () => {
  const batch=groups([[share('waitlocal')]]), {send,store,runner}=await fixture(batch);
  const groupId=batch.groups[0].id;
  const lease=async()=> (await send({type:'batch.fileLease',owner:'文件宿主',bulkLocal:true})).lease;
  const release=token=>send({type:'batch.fileAck',owner:'文件宿主',token,release:true});
  async function enqueue(requestId){const {choices}=await send({type:'batch.groupSaveChoices',groupId});await send({type:'batch.manualGroupSave',groupId,requestId,selected:choices});}
  let lock=await lease(); await enqueue('目录已变');
  await store.updateBatch(batch.id,b=>{b.groups[0].dirPath='/已经改变';return b;});await release(lock.token);
  let b=await store.getBatch(batch.id);assert.equal(b.resources[0].status,'pending_validation');assert.match(b.groups[0].manualSave.message,/已变化/);
  lock=await lease();await enqueue('取消排队');await runner.pause(batch.id);await release(lock.token);
  b=await store.getBatch(batch.id);assert.equal(b.resources[0].status,'pending_validation');assert.deepEqual(b.manualSaveQueue,[]);assert.match(b.groups[0].manualSave.message,/已取消/);
});

test('手动另存仅本地的支持平台必须显式授权，保留原先双文件义务且不能跨组操作', async () => {
  const batch=groups([[share('localcloud')],[share('outside')]]), paths=[]; Object.assign(batch.resources[0],{mode:'local',status:'local_saved',dirPath:'/核对时的实际目录'});
  const {store,send}=await fixture(batch,{baidu:{async inspectShare(){return {ok:true,inventoryComplete:true,maxChunkSize:1,entries:[{id:'x'}]};},async saveChunk(link,options){paths.push(options.dirPath);return {status:'confirmed'};}}});
  const groupId=batch.groups[0].id, {choices}=await send({type:'batch.groupSaveChoices',groupId});
  assert.ok(choices[0].confirm); const request={type:'batch.manualGroupSave',groupId,requestId:'另存',selected:choices};
  await assert.rejects(send({...request,groupId:batch.groups[1].id,confirmed:true}),/不属于/); await assert.rejects(send(request),/确认/);
  await send({...request,confirmed:true}); await completed(store,batch.id);assert.deepEqual(paths,[choices[0].path]);
  const env=files(send);try{await env.writer.processLocal(batch.id);assert.ok(env.contents.mapping.includes('localcloud') && env.contents.other.includes('localcloud'));}finally{await env.writer.stop();}
});

test('组任务暂停恢复后只重试选中的链接；缺少或伪造组号不能转为全批', async () => {
  const batch=groups([[share('own')],[share('else')],null]);
  const {store,send,runner}=await fixture(batch,{baidu:{
    async inspectShare(){return {ok:true,inventoryComplete:true,maxChunkSize:1,entries:[{id:'x'}]};},
    async saveChunk(){return {status:'confirmed'};},
  }});
  for(const groupId of [undefined,'不存在']) await assert.rejects(send({type:'batch.command',command:'start',mode:'groupSave',groupId}),/网页组/);
  batch.resources[0].nextCheckAt=Date.now()+60000;
  await store.putBatch(batch);
  await send({type:'batch.command',command:'start',mode:'groupSave',groupId:batch.groups[0].id});
  await runner.pause(batch.id);
  await store.updateBatch(batch.id,b=>recoverBatch(b,{browserRestart:true}));
  await runner.resume(batch.id);
  const saved=await completed(store,batch.id);
  assert.equal(saved.resources[0].status,'cloud_saved'); assert.equal(saved.resources[1].status,'pending_validation'); assert.equal(saved.pages[2].status,'queued');
});

// 仿照文件句柄追加语义（包括写入成功但 close 回报丢失），便于检验重试的真实文本。
function files(send) {
  const contents={mapping:'原有记录',other:''}, permissions={mapping:'granted',other:'granted'}, lost={};
  const reads={mapping:0,other:0};
  const handles=Object.fromEntries(Object.keys(contents).map(kind=>[kind,{
    async queryPermission(){return permissions[kind];},
    async getFile(){reads[kind]++;return new Blob([contents[kind]]);},
    async createWritable(){let suffix='';return {async seek(n){assert.equal(n,new Blob([contents[kind]]).size);},
      async write(text){suffix+=text;},async close(){contents[kind]+=suffix;if(lost[kind])throw Error('提交回报丢失');},async abort(){}};},
  }]));
  return {writer:createFileWriter({sendCommand:send,handleStore:{getHandle:async kind=>handles[kind]}}),contents,permissions,lost,reads,handles};
}
test('批量本地处理在仅扫描后可独立双写；只移除双文件齐全的纯本地组，保留共享、混合和未完成组', async () => {
  const batch=groups([[local('shared'),local('only')],[local('shared'),share('already'),share('pending')],[local('locked')],null,[local('skipped')]]);
  batch.resources.find(r=>r.url===share('already')).status='cloud_saved';
  Object.assign(batch.pages[2],{status:'needs_attention',purchaseRequired:true});
  Object.assign(batch.resources.find(r=>r.url===local('skipped')),{mode:'skip',status:'skipped'});
  const {store,send}=await fixture(batch); const env=files(send);
  assert.equal(typeof env.writer.processLocal,'function','缺少手动批量处理本地链接');
  const report=await env.writer.processLocal(batch.id);
  const saved=await store.getBatch(batch.id);
  assert.deepEqual(saved.groups.map(g=>g.id),batch.groups.slice(1).map(g=>g.id));
  assert.equal(saved.resources.find(r=>r.url===local('shared')).groupId,batch.groups[1].id);
  assert.equal(saved.resources.find(r=>r.url===local('shared')).fileStatus,'written');
  assert.deepEqual((await store.listLocalRecords(batch.id)).map(r=>r.url).sort(),[local('shared'),local('locked')].sort());
  assert.equal(report.removedGroups,1); assert.equal(report.written,6);
  assert.equal(env.contents.mapping.trimEnd().split('\n').length,7); assert.equal(env.contents.other.trimEnd().split('\n').length,3);
  assert.ok(env.contents.mapping.includes(share('already'))); assert.ok(!env.contents.other.includes(share('already')));
  assert.ok(env.contents.mapping.includes(share('pending')) && env.contents.mapping.includes('/skipped'));
  assert.ok(!env.contents.other.includes(share('pending')) && !env.contents.other.includes('/skipped'));
  assert.deepEqual(env.reads,{mapping:1,other:1},'每个目标文件一次读完后再批量追加');
  assert.equal(saved.resources.find(r=>r.url===share('pending')).status,'pending_validation'); assert.equal(saved.pages.find(p=>p.id===batch.pages[3].id).status,'queued');
  const original={...env.contents}; await env.writer.processLocal(batch.id);
  assert.deepEqual(env.contents,original); await env.writer.stop();
  await send({type:'batch.appendTabs'});
  assert.ok(!(await store.getBatch(batch.id)).pages.some(p=>p.url===batch.pages[0].url),'追加新标签不能把原来就开着、已清理的组加回来');
});

test('两个配置指向同一个文件时保留组并指出需要选择不同的第三方文件', async () => {
  const batch=groups([[local('separate')]]), {store,send}=await fixture(batch), env=files(send);
  env.handles.other=env.handles.mapping;
  const report=await env.writer.processLocal(batch.id), row=(await store.getBatch(batch.id)).resources[0];
  assert.equal(report.removedGroups,0); assert.equal(row.fileWrites.mapping.status,'written');
  assert.equal(row.fileWrites.other.status,'needs_permission'); assert.match(row.fileWrites.other.error,/不同/);
  await env.writer.stop();
});

test('整批映射包含失败、待确认和待核对的链接，不碰云端回执、不扩大第三方范围', async () => {
  const batch=groups([[share('failed'),share('receipt'),local('conflict')]]);
  Object.assign(batch.resources[0],{status:'failed',error:'链接已失效'});
  Object.assign(batch.resources[1],{status:'pending_confirmation',chunks:[{status:'pending',receipt:{taskId:'保留'}}]});
  Object.assign(batch.resources[2],{status:'needs_attention',passwordCandidates:['aaa1','bbb2']});
  const {send,store}=await fixture(batch), env=files(send);
  try {
    await env.writer.drain(batch.id); assert.deepEqual(env.reads,{mapping:0,other:0},'自动追加仍不处理未完成项');
    const report=await env.writer.processLocal(batch.id), after=await store.getBatch(batch.id);
    assert.deepEqual([report.mappingWritten,report.mappingTotal,report.removedGroups],[3,3,0]);
    for(const row of after.resources){assert.ok(env.contents.mapping.includes(row.url));assert.equal(row.fileWrites.mapping.status,'written');}
    assert.deepEqual(after.resources.map(r=>r.status),['failed','pending_confirmation','needs_attention']);
    assert.deepEqual(after.resources[1].chunks,batch.resources[1].chunks); assert.equal(env.contents.other,'');
    const text=env.contents.mapping;await env.writer.processLocal(batch.id);assert.equal(env.contents.mapping,text);
  } finally {await env.writer.stop();}
});

test('映射写入失败可单条补写；改过地址的新链接不沿用旧映射回执',async()=>{
  const batch=groups([[share('before'),share('stay')]]), {send,store}=await fixture(batch), env=files(send);
  try {
    env.permissions.mapping='prompt';let report=await env.writer.processLocal(batch.id);
    assert.deepEqual([report.mappingWritten,report.mappingTotal],[0,2]);
    env.permissions.mapping='granted';await env.writer.retry(batch.id,batch.resources[0].id);
    let saved=await store.getBatch(batch.id);assert.equal(saved.resources[0].fileWrites.mapping.status,'written');
    assert.equal(saved.resources[1].fileWrites.mapping.status,'needs_permission');assert.equal(env.contents.other,'');
    await send({type:'batch.edit',resourceId:saved.resources[0].id,version:saved.resources[0].version,patch:{url:share('after'),pwd:'ab12'}});
    saved=await store.getBatch(batch.id);assert.notEqual(saved.resources[0].fileWrites?.mapping?.status,'written');
    await env.writer.processLocal(batch.id);const mapping=env.contents.mapping;
    for(const name of ['before','after','stay']) assert.equal(mapping.split(share(name)).length,2);
    assert.ok(mapping.includes('提取码:ab12')); await env.writer.processLocal(batch.id);assert.equal(env.contents.mapping,mapping);
  } finally {await env.writer.stop();}
});

test('本地旧行携带未决云端提交不能自动删除追踪', async () => {
  const batch=groups([[local('historic')]]), {store,send}=await fixture(batch), env=files(send);
  await store.updateBatch(batch.id,b=>{Object.assign(b.resources[0],{status:'local_saved',cloudSubmissionUncertain:true});return b;});
  assert.equal((await env.writer.processLocal(batch.id)).removedGroups,0);
  assert.equal((await store.getBatch(batch.id)).resources[0].cloudSubmissionUncertain,true);
  await env.writer.stop();
});
test('未授权或写入结果不明不能标完或删组；再次点击先核对文件，不重复已有行', async () => {
  const batch=groups([[local('keep')]]), {store,send}=await fixture(batch), env=files(send);
  env.permissions.other='prompt';
  assert.equal(typeof env.writer.processLocal,'function','缺少手动批量处理本地链接');
  let report=await env.writer.processLocal(batch.id);
  let row=(await store.getBatch(batch.id)).resources[0];
  assert.equal(report.removedGroups,0); assert.equal(report.pending,1);
  assert.equal(row.fileWrites.mapping.status,'written'); assert.equal(row.fileWrites.other.status,'needs_permission');
  const mapping=env.contents.mapping; env.permissions.other='granted'; env.lost.other=true;
  report=await env.writer.processLocal(batch.id); row=(await store.getBatch(batch.id)).resources[0];
  assert.equal(report.removedGroups,0); assert.equal(row.fileWrites.other.status,'unknown'); const third=env.contents.other;
  delete env.lost.other; report=await env.writer.processLocal(batch.id);
  assert.equal(report.removedGroups,1); assert.equal(env.contents.mapping,mapping); assert.equal(env.contents.other,third);
  assert.equal((await store.getBatch(batch.id)).resources.length,0); await env.writer.stop();
});

test('577 条本地链接按文件合并核对，每份只读一次且覆盖首尾资源', async () => {
  const batch=groups([Array.from({length:577},(_,i)=>local('item'+i))]), {store,send}=await fixture(batch), env=files(send);
  const report=await env.writer.processLocal(batch.id);
  assert.deepEqual([report.written,report.pending,report.removedGroups],[577,0,1]);
  assert.deepEqual(env.reads,{mapping:1,other:1});
  assert.equal(env.contents.mapping.trimEnd().split('\n').length,578);
  assert.equal(env.contents.other.trimEnd().split('\n').length,577);
  assert.ok(env.contents.mapping.includes('/item0 |') && env.contents.other.includes('/item576 |'));
  assert.equal((await store.getBatch(batch.id)).pages.length,0);
  await env.writer.stop();
});
