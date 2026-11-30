import test from 'node:test';
import assert from 'node:assert/strict';
import {launchFixture} from './helpers/batch-browser.js';

// 两个预加载的合成官网页分别供检查与提交使用。浏览器运行真正的扩展和 MAIN 脚本，但所有 HTTPS 请求本地拦截。
test('独立 Edge 的迅雷单页保存经真实扩展权限、官网上下文和回执返回成功', {timeout:45000}, async t=>{
  const env=await launchFixture(t,{edge:true,root:process.env.XUNLEI_TEST_EXTENSION_DIR});
  const share='https://pan.xunlei.com/s/demo';
  for(const slot of [1,2]){
    const page=await env.browser.newPage();
    await page.setRequestInterception(true);
    page.on('request',req=>req.isNavigationRequest()?req.respond({contentType:'text/html',body:'<!doctype html><title>迅雷官网合成测试</title>'}):req.abort());
    await page.goto(share+'?slot='+slot);
    await page.evaluate(()=>{
      const folder={id:'dest',name:'测试目录',parent_id:'',kind:'drive#folder'};
      const state={users:{curUser:{userId:'synthetic'}},share:{shareInfo:{}},drive:{lists:{},all:{}},safebox:{isIn:false}};
      window.$nuxt={$store:{state,getters:{},async dispatch(action,args){
        if(action==='share/getShare'){
          state.share.shareInfo={shareStatusName:'OK',passCodeToken:'fixture'};
          return {share_status:'OK',next_page_token:'',files:['A','B'].map(id=>({id,name:'分卷'+id,size:'10',kind:'drive#file'}))};
        }
        if(action==='drive/getFiles'){
          if(args.parent_id!=='')throw Error('目录不符');
          Object.assign(state.drive,{parentId:'',pageToken:'',hasMore:false});state.drive.lists[args.route]=['dest'];state.drive.all.dest=folder;return 'success';
        }
        if(action==='share/postRestore' && args.parent_id==='dest' && args.share_id==='demo' && args.file_ids.join(',')==='A,B' &&
           args.specify_parent_id && args.pass_code_token==='fixture'){
          localStorage.setItem('syntheticWrites',String(1+Number(localStorage.getItem('syntheticWrites'))));
          return {share_status:'OK',restore_status:'RESTORE_COMPLETE',file_id:'dest',restore_task_id:'fixture-receipt',params:{total_count:'2'}};
        }
        throw Error('非预期动作');
      }}};
    });
  }
  const admin=await env.browser.newPage();await admin.goto(env.origin+'/options/settings.html');await admin.bringToFront();
  assert.ok(await admin.$('button[data-platform=xunlei]'));
  // 仅替换新页的来源，脚本注入、实际 URL 检查、未接管的标签清理均由真实扩展执行。
  await env.worker.evaluate(async url=>{
    const pending=(await chrome.tabs.query({url:url+'*'})).sort((a,b)=>a.id-b.id);
    const original=chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create=async data=>data.url===url+'?pwd=test' && pending.length?pending.shift():original(data);
  },share);
  const result=await admin.evaluate(async url=>chrome.runtime.sendMessage({type:'saveLink',text:url,pwd:'test',dirPath:'/测试目录'}),share);
  assert.equal(result.ok,true,result.message);assert.equal(result.count,2);assert.ok(!result.pending);
  const observer=await env.browser.newPage();await observer.setRequestInterception(true);
  observer.on('request',r=>r.respond({contentType:'text/html',body:'<!doctype html><title>只读验收页</title>'}));
  await observer.goto(share+'?readback=1');
  assert.equal(await observer.evaluate(()=>localStorage.getItem('syntheticWrites')),'1');
});
