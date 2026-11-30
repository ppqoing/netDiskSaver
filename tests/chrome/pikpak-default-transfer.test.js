import test from 'node:test';
import assert from 'node:assert/strict';
import {launchFixture} from './helpers/batch-browser.js';

// 在真正扩展里触发保存；模拟网站只实现网页本身的点击和公开结果，禁止公网，绝不动真实账号。
for(const edge of [true,false])test((edge?'Edge':'Chrome')+' 发布版 PikPak 默认位置：一次原生点击，异步返回后定位云盘新文件', {timeout:55000},async t=>{
  const env=await launchFixture(t,{edge,root:process.env.PIKPAK_TEST_EXTENSION_DIR});
  const address='https://mypikpak.com/s/example',drive='https://mypikpak.com/drive/all';
  for(const [slot,url] of [address,address,drive].entries()){
    const p=await env.browser.newPage();await p.setRequestInterception(true);
    p.on('request',q=>q.isNavigationRequest()?q.respond({contentType:'text/html; charset=UTF-8',body:'<!doctype html><div id="app"></div><div id="__pikcloud"><button class="restore-btn">保存选中文件到我的 PikPak</button></div>'}):q.abort());
    await p.goto(url+'?fixture='+slot);await p.evaluate(()=>{
      const file={id:'source',kind:'drive#file',name:'示例.mp4',size:'460577049'};
      const share={data:{share_status:'OK',file_num:'1',next_page_token:'',files:[file]},curDirFiles:[file],selectedIds:[],restoreResult:{status:'UNKNOWN'},restoreCache:{},
        setSelectedIds(ids){this.selectedIds=ids;}};
      const disk={async getFolderCrumbsFromServer(id){return id==='copy'?[{id:'top',name:'来自分享'},{id:'copy',name:'示例.mp4'}]:[];},
        getFileById(id){return id==='top'?{id,parent_id:''}:{id,parent_id:'top',kind:'drive#file',size:'460577049'};}};
      const stores=new Map([['userInfo',{userId:'synthetic'}],['share',share],['file',disk]]);
      for(const el of document.querySelectorAll('#app,#__pikcloud'))el.__vue_app__={config:{globalProperties:{$pinia:{_s:stores}}}};
      document.querySelector('button').onclick=()=>{
        if(share.selectedIds.join(',')!=='source')return;
        localStorage.setItem('fixture-writes',String(1+Number(localStorage.getItem('fixture-writes'))));
        setTimeout(()=>{share.restoreCache.savedIds=['source'];share.restoreResult={status:'SUCCEED',fileIds:['copy'],parentId:'top'};},80);
      };
    });
  }
  const admin=await env.browser.newPage();await admin.goto(env.origin+'/options/settings.html');await admin.bringToFront();
  await env.worker.evaluate(async urls=>{
    const pending=(await chrome.tabs.query({})).filter(t=>t.url?.includes('?fixture=')).sort((a,b)=>a.id-b.id);
    const original=chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create=async data=>{if(!urls.includes(data.url))return original(data);const i=pending.findIndex(t=>t.url.split('?')[0]===data.url);
      if(i<0)throw Error('不应额外打开官网');return pending.splice(i,1)[0];};
  },[address,drive]);
  const result=await admin.evaluate(url=>chrome.runtime.sendMessage({type:'saveLink',text:url,dirPath:'/不能建目录'}),address);
  assert.equal(result.ok,true,result.message);assert.equal(result.count,1);assert.equal(result.destination.path,'/来自分享');assert.equal(result.destination.fileId,'copy');
  const observer=await env.browser.newPage();await observer.setRequestInterception(true);observer.on('request',q=>q.respond({contentType:'text/html',body:'<!doctype html>'}));
  await observer.goto(address+'?after=1');assert.equal(await observer.evaluate(()=>localStorage.getItem('fixture-writes')),'1');
  // 把实际返回的回执放进组卡，验证用户看到、能够打开的是官网位置而非组目录。
  await admin.goto(env.origin+'/batch/manager.html');
  const batchId=await admin.evaluate(async d=>{
    const {createBatch,addExtraction}=await import('./model.js'),{createBatchStore}=await import('./store.js');
    let b=createBatch({windowId:7,tabs:[{id:1,url:'https://fixture.test/post',title:'我的组'}],settings:{pikpakLocal:false}});
    b=addExtraction(b,b.pages[0].id,{url:b.pages[0].url,links:[{url:'https://mypikpak.com/s/example'}]});
    Object.assign(b.resources[0],{mode:'cloud',status:'cloud_saved',dirPath:'/不能建目录',destination:d,
      chunks:[{id:'a',status:'confirmed',entryIds:['source'],receipt:{destination:d}},
        {id:'b',status:'confirmed',entryIds:['two'],receipt:{destination:{...d,fileId:'copy2',fileName:'另一个文件'}}}]});
    await createBatchStore().putBatch(b);return b.id;
  },result.destination);
  await admin.goto(env.origin+'/batch/manager.html?batchId='+batchId);
  await admin.waitForSelector('.resource-card .destination-path');
  assert.match(await admin.$eval('.resource-card .destination-path',n=>n.textContent),/PikPak 实际位置：\/来自分享/);
  const positions=await admin.$$eval('.resource-card details a',links=>links.map(a=>a.href));
  assert.deepEqual(positions,['copy','copy2'].map(id=>'https://mypikpak.com/drive/recent/top?action=highlight_files&file_ids='+id));
});
