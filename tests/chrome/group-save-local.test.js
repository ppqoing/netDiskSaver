import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 独立 Edge 只使用浏览器私有临时文件；百度返回合成的目标路径回执，不访问真实账号。
test('从筛选后的组卡转存，批量双写后保留混合组和跨刷新可见的标记', {timeout:60000}, async t => {
  const env=await launchFixture(t,{edge:true,root:process.env.GROUP_FILES_TEST_EXTENSION_DIR});
  const page=await env.browser.newPage(); await page.goto(env.origin+'/batch/manager.html');
  await page.waitForFunction(()=>!document.querySelector('#create-batch').disabled);
  const keys=await page.evaluate(async()=>{
    const {createBatch,addExtraction}=await import('./model.js'), {createBatchStore}=await import('./store.js');
    const store=createBatchStore(), groups=[['https://pan.xunlei.com/s/justlocal'],['https://pan.baidu.com/s/1clouditem','https://pan.xunlei.com/s/mixedlocal'],['https://pan.baidu.com/s/1outside']];
    let b=createBatch({windowId:7,settings:{delaySeconds:0},tabs:groups.map((_,i)=>({id:i+1,url:'https://example.test/'+i,title:['已写本地组','已存网盘组','仅扫描组'][i]}))});
    groups.forEach((links,i)=>{const p=b.pages[i];b=addExtraction(b,p.id,{url:p.url,links:links.map(url=>({url,pwd:'ab12'}))});});
    b.groups[1].dirPath='/组目录'; await store.putBatch(b);
    const directory=await navigator.storage.getDirectory();
    for(const name of ['mapping','other']) await store.setHandle(name,await directory.getFileHandle(name+'.txt',{create:true}));
    return {id:b.id,group:b.groups[1].id,cloud:b.resources[1].id};
  });
  await env.worker.evaluate(()=>{
    globalThis.submitted=[]; globalThis.fetch=async(input,options={})=>{
      const u=new URL(input), path=new URLSearchParams(options.body).get('path');
      if(u.pathname==='/share/verify') return Response.json({errno:0});
      if(u.pathname==='/share/list') return Response.json({errno:0,share_id:17,uk:9,list:[{fs_id:75,server_filename:'资源.txt',isdir:0,size:28}]});
      if(u.pathname==='/api/gettemplatevariable') return Response.json({result:{bdstoken:'fixture'}});
      if(u.pathname==='/api/create') return Response.json({errno:0,path});
      if(u.pathname==='/share/transfer'){globalThis.submitted.push(path);return Response.json({errno:0,extra:{list:[{to:path+'/资源.txt'}]}});}
      throw Error('未声明的网盘请求');
    };
  });
  await page.goto(env.origin+'/batch/manager.html?batchId='+keys.id);
  await page.waitForSelector('.resource-group');
  assert.equal(await page.$$('.save-group-cloud').then(items=>items.length),3,'每个网页组都要显示转存按钮');
  assert.equal(await page.$$eval('.save-group-cloud',buttons=>buttons.every(b=>!b.disabled)),true,'即使只有本地链接，组按钮也可点击查看原因');
  const group='[data-group-id="'+keys.group+'"]', cloud='[data-resource-id="'+keys.cloud+'"]';
  await page.locator('.resource-group:first-of-type .save-group-cloud').click();
  await page.waitForSelector('.manual-save-dialog[open]');
  assert.equal(await page.$eval('.manual-save-choices input',el=>el.checked),false,'本地迅雷不默认勾选');
  await page.locator('.manual-save-cancel').click();
  assert.deepEqual(await env.worker.evaluate(async()=>(await chrome.storage.local.get('resourceNames')).resourceNames || []),[],'扫描不应把原标题提前记入库');
  await page.select('#filter','local'); // 隐藏云端行不改变按钮的组范围。
  await page.locator(group+' .save-group-cloud').click();
  await page.waitForSelector('.manual-save-dialog[open]');await page.locator('.manual-save-submit').click();
  await page.waitForFunction(()=>document.querySelector('#scope').textContent.includes('本轮处理结束'));
  await page.select('#filter','all');
  await page.waitForFunction(s=>document.querySelector(s+' .save-state')?.textContent.includes('云端已确认'),{},cloud);
  assert.deepEqual(await env.worker.evaluate(()=>globalThis.submitted),['/组目录']);
  assert.equal(await page.$eval('#auto-file',e=>e.checked),false);
  await page.waitForFunction(async()=>(await chrome.storage.local.get('resourceNames')).resourceNames?.includes('已存网盘组'));
  await page.locator('#process-local').click();
  await page.waitForFunction(()=>document.querySelectorAll('.resource-group').length===2 &&
    document.querySelectorAll('.local-write-mark.state-written').length===3);
  await page.reload(); await page.waitForSelector(cloud+' .local-write-mark.state-written');
  assert.deepEqual(await env.worker.evaluate(async()=>(await chrome.storage.local.get('resourceNames')).resourceNames.sort()),['已存网盘组','已写本地组'].sort(),'只写映射的未执行云端项不进入名称库');
  assert.match(await page.$eval('#local-files-result',e=>e.textContent),/移除.*1.*组/);
  const texts=await page.evaluate(async()=>{
    const {createBatchStore}=await import('./store.js'), s=createBatchStore();
    return Promise.all(['mapping','other'].map(async k=>(await (await s.getHandle(k)).getFile()).text()));
  });
  assert.equal(texts[0].trimEnd().split('\n').length,4); assert.equal(texts[1].trimEnd().split('\n').length,2);
  assert.ok(texts[0].includes('outside') && !texts[1].includes('outside') && !texts[1].includes('clouditem'));
  assert.deepEqual(await env.worker.evaluate(()=>globalThis.submitted),['/组目录']);
  // 在旧批次手工核对后重存：取消不发请求，显式确认才真的再转存一次。
  await page.locator(group+' .save-group-cloud').click();
  await page.waitForSelector('.manual-save-dialog[open]');
  await page.locator('.manual-save-cancel').click();
  assert.deepEqual(await env.worker.evaluate(()=>globalThis.submitted),['/组目录']);
  await page.locator(group+' .save-group-cloud').click(); await page.waitForSelector('.manual-save-dialog[open]');
  await page.$$eval('.manual-save-choices label',labels=>{const box=labels.find(el=>el.textContent.includes('pan.baidu.com'))?.querySelector('input');if(box && !box.checked)box.click();});
  await page.locator('.manual-save-submit').click();
  await page.waitForFunction(async id=>{
    const {createBatchStore}=await import('./store.js'), b=await createBatchStore().getBatch(id);
    return b.status==='completed' && b.resources.some(r=>r.previousCloudSave?.submitted && r.status==='cloud_saved');
  },{},keys.id);
  assert.deepEqual(await env.worker.evaluate(()=>globalThis.submitted),['/组目录','/组目录']);
  await page.waitForFunction(s=>document.querySelector(s+' .manual-save-note')?.textContent.includes('已确认 1/1'),{},group);
});

// 通过管理页真正点按钮，只配置映射文件，不让“没有本地项”或界面筛选挡住全量记录。
test('只有未转存与跳过项时也能写全量映射，重复点击不追加、不触发网盘请求', {timeout:30000}, async t=>{
  const env=await launchFixture(t,{edge:true,root:process.env.GROUP_FILES_TEST_EXTENSION_DIR});
  const page=await env.browser.newPage();await page.goto(env.origin+'/batch/manager.html');
  const id=await page.evaluate(async()=>{
    const {createBatch,addExtraction}=await import('./model.js'),{createBatchStore}=await import('./store.js');
    let b=createBatch({windowId:7,tabs:[{id:1,url:'https://example.test/test'}]});
    b=addExtraction(b,b.pages[0].id,{url:b.pages[0].url,links:[{url:'https://pan.baidu.com/s/1pending'},{url:'https://pan.quark.cn/s/aaa111'}]});
    Object.assign(b.resources[1],{mode:'skip',status:'skipped'});
    const s=createBatchStore();await s.putBatch(b);await s.setHandle('mapping',await (await navigator.storage.getDirectory()).getFileHandle('all.txt',{create:true}));return b.id;
  });
  await env.worker.evaluate(()=>{globalThis.netCalls=0;globalThis.fetch=()=>{globalThis.netCalls++;throw Error('仅应写本地文件');};});
  await page.goto(env.origin+'/batch/manager.html?batchId='+id);await page.waitForSelector('.resource-card');
  await page.select('#filter','local');assert.equal(await page.$eval('#process-local',b=>b.disabled),false);
  const read=()=>page.evaluate(async()=>{const {createBatchStore}=await import('./store.js');return (await (await createBatchStore().getHandle('mapping')).getFile()).text();});
  await page.locator('#process-local').click();await page.waitForFunction(()=>document.querySelector('#local-files-result').textContent.includes('2/2') && !document.querySelector('#process-local').disabled);
  const first=await read();assert.equal(first.trimEnd().split('\n').length,2);assert.ok(first.includes('1pending') && first.includes('aaa111'));
  await page.locator('#process-local').click();await page.waitForFunction(()=>document.querySelector('#local-files-result').textContent.includes('2/2') && !document.querySelector('#process-local').disabled);
  assert.equal(await read(),first);await page.reload();await page.waitForSelector('.local-write-mark.state-written');
  assert.deepEqual(await page.$$eval('.save-state',nodes=>nodes.map(n=>n.textContent)),['处理：待校验','处理：已跳过']);
  assert.equal(await env.worker.evaluate(()=>globalThis.netCalls),0);
});
