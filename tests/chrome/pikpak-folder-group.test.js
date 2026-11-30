import test from 'node:test';
import assert from 'node:assert/strict';
import {launchFixture} from './helpers/batch-browser.js';

// 从真实组卡按钮开始验证。只有第三方官网由本机模拟；未登录任何真实账号，也不会发送公网请求。
for(const edge of [true,false])test((edge?'Edge':'Chrome')+' 本组转存：自动展开的唯一目录仍作为一个文件夹保存', {timeout:55000},async t=>{
  const env=await launchFixture(t,{edge,root:process.env.PIKPAK_TEST_EXTENSION_DIR});
  const base='https://mypikpak.com/s/group-case',scoped=base+'/opaque-dir',drive='https://mypikpak.com/drive/all';
  // 两个分享页分别供校验和提交；官网即使从根打开也会进入同一个目录。
  for(const [slot,url] of [scoped,scoped,drive].entries()){
    const page=await env.browser.newPage();await page.setRequestInterception(true);
    page.on('request',q=>q.isNavigationRequest()?q.respond({contentType:'text/html; charset=UTF-8',body:'<!doctype html><div id="app"></div><div id="__pikcloud"><button class="restore-btn">保存全部文件到我的 PikPak</button></div>'}):q.abort());
    await page.goto(url+'?slot='+slot);await page.evaluate(()=>{
      const folder={id:'official-folder',name:'示例文件夹',kind:'drive#folder',parent_id:''};
      const children=[10,20,30,40].map((size,i)=>({id:'child'+i,name:'子文件'+i,kind:'drive#file',size:String(size),parent_id:folder.id}));
      const list=files=>({files,next_page_token:'',share_status:'OK'});
      const share={data:{...list([folder]),file_num:'1'},dirs:[folder],detail:{[folder.id]:list(children)},curDirFiles:children,
        selectedIds:[],restoreResult:{status:'UNKNOWN'},restoreCache:{},setSelectedIds(ids){this.selectedIds=ids;}};
      const disk={getFolderCrumbsFromServer:async id=>id==='copy'?[{id:'cloud',name:'官网目录'},{id,name:folder.name}]:[],
        getFileById:id=>id==='cloud'?{id,parent_id:''}:{id,parent_id:'cloud',kind:'drive#folder'}};
      const stores=new Map([['share',share],['file',disk],['userInfo',{userId:'synthetic'}]]);
      for(const n of document.querySelectorAll('#app,#__pikcloud'))n.__vue_app__={config:{globalProperties:{$pinia:{_s:stores},$route:{path:location.pathname}}}};
      document.querySelector('button').onclick=()=>{
        localStorage.setItem('fixture-folder-clicks',String(1+Number(localStorage.getItem('fixture-folder-clicks'))));
        if(share.selectedIds.length)return;
        share.restoreCache.savedIds=children.map(f=>f.id);share.restoreResult={status:'SUCCEED',fileIds:['copy'],parentId:'cloud'};
      };
    });
  }
  const admin=await env.browser.newPage();await admin.goto(env.origin+'/batch/manager.html');await admin.bringToFront();
  await env.worker.evaluate(async urls=>{
    const tabs=await chrome.tabs.query({}),original=chrome.tabs.create.bind(chrome.tabs),used=new Set();
    chrome.tabs.create=async opts=>{const slot=urls.indexOf(opts.url);if(slot<0)return original(opts);
      if(used.has(slot)||opts.active!==false)throw Error('不应重复打开官网或离开管理页');used.add(slot);
      return chrome.tabs.get(tabs.find(t=>t.url?.endsWith('?slot='+slot)).id);};
  },[scoped,base,drive]);
  const batchId=await admin.evaluate(async url=>{
    const {createBatch,addExtraction}=await import('./model.js'),{createBatchStore}=await import('./store.js');
    const current=await chrome.tabs.getCurrent(),post='https://fixture.test/post';
    let b=createBatch({windowId:current.windowId,tabs:[{id:current.id,url:post,title:'目录转存测试'}],settings:{pikpakLocal:false,delaySeconds:0}});
    b=addExtraction(b,b.pages[0].id,{url:post,links:[{url}]});await createBatchStore().putBatch(b);return b.id;
  },scoped);
  await admin.goto(env.origin+'/batch/manager.html?batchId='+batchId);
  await admin.waitForSelector('.save-group-cloud');await admin.click('.save-group-cloud');
  const result=await admin.waitForFunction(async id=>{
    const {createBatchStore}=await import('./store.js'),b=await createBatchStore().getBatch(id),row=b.resources[0];
    return ['cloud_saved','failed','needs_attention','pending_confirmation'].includes(row.status)?row:false;
  },{timeout:24000,polling:180},batchId);
  const row=await result.jsonValue();assert.equal(row.status,'cloud_saved',row.message||row.error);
  assert.equal(row.url,scoped);assert.equal(row.size.bytes,'100');assert.equal(row.chunks.length,1);
  assert.deepEqual(row.chunks[0].entryIds,['official-folder']);assert.equal(row.chunks[0].receipt.folderPath,'opaque-dir');
  assert.equal(row.destination.fileId,'copy');assert.equal(row.destination.path,'/官网目录');
  await admin.waitForFunction(()=>document.querySelector('.resource-card .destination-path')?.textContent.includes('/官网目录'));
  const observer=await env.browser.newPage();await observer.setRequestInterception(true);
  observer.on('request',q=>q.respond({contentType:'text/html',body:'<!doctype html>'}));
  await observer.goto(base+'?done');assert.equal(await observer.evaluate(()=>localStorage.getItem('fixture-folder-clicks')),'1');
});
