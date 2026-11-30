import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {canQuerySaveReceipt} from '../batch/saved-evidence.js';
import {createBatchRouter} from '../batch/router.js';
import {createBatch,defaultMode} from '../batch/model.js';

const api=await import('../api/pikpak-default.js').catch(()=>({}));
const web=await import('../api/pikpak-web.js').catch(()=>({}));
const loc=await import('../lib/pikpak-location.js').catch(()=>({}));
const parsed={platform:'pikpak',shareId:'example',pwd:''}, owner='a'.repeat(64);
test('新批次未选云端时 PikPak 仅本地，显式取消选项仍可转存',()=>{
  const batch=settings=>createBatch({windowId:1,tabs:[],settings}).settings;
  assert.equal(defaultMode('pikpak',batch({})),'local');
  assert.equal(defaultMode('pikpak',batch({pikpakLocal:false})),'cloud');
});

// 边界只模拟官网：分享提交先受理，稍后官网才给出本次来源与新云盘文件的对应关系。
function fixture(mode='success'){
  assert.equal(typeof api.createPikpakDefaultProvider,'function','缺少 PikPak 官网默认目录适配');
  const calls=[],entries=[{id:'source',name:'示例.mp4',kind:'file',bytes:'460577049'}];
  const open=async(share,work)=>work(async(op,args={})=>{
    calls.push(op);
    if(op==='page')return {ok:true,items:entries,nextCursor:'',count:1};
    if(op==='prepare')return {ok:true};
    if(op==='restore'){if(mode==='lost')throw Error('网页已断开');return {ok:true,parent:'folder',copies:['new-file'],taskId:'task-1'};}
    if(op==='locate'){if(mode==='missing')throw Error('未找到');return {ok:true,path:'/来自分享',name:'示例.mp4',fileId:'new-file',parent:'folder'};}
    throw Error('不应该发送其他命令：'+op);
  },{key:owner,loggedIn:true});
  return {provider:api.createPikpakDefaultProvider(open),calls};
}
test('PikPak 官网默认位置：不创建组目录，收到官网结果后用实际文件 ID 定位，只提交一次',async()=>{
  const {provider,calls}=fixture();const checkpoints=[];
  const r=await provider.saveChunk(parsed,{entryIds:['source'],dirPath:'/组目录/不能使用',inspectionKey:owner},async c=>checkpoints.push(structuredClone(c)));
  assert.equal(r.status,'confirmed');assert.equal(calls.filter(x=>x==='restore').length,1);assert.ok(!calls.includes('mkdir'));
  assert.equal(checkpoints[0].destination.mode,'pikpak-default');assert.equal(checkpoints[0].destination.path,'');
  assert.equal(r.receipt.destination.path,'/来自分享');assert.equal(r.receipt.destination.fileId,'new-file');
  assert.equal(r.receipt.taskId,'task-1');assert.ok(!JSON.stringify(r).includes('组目录'));
  const again=await provider.confirmChunk(parsed,r.receipt);assert.equal(again.status,'confirmed');assert.equal(calls.filter(x=>x==='restore').length,1);
});
test('PikPak 提交后断线或不能定位，保留实际位置线索但不误报、不重提',async()=>{
  for(const mode of ['lost','missing']){
    const {provider,calls}=fixture(mode);
    const r=await provider.saveOne(parsed,'/不能使用');assert.equal(r.ok,false);assert.equal(r.pending,true);assert.equal(r.retrySafe,false);
    assert.equal(calls.filter(x=>x==='restore').length,1);assert.ok(!JSON.stringify(r).includes('不能使用'));
    if(mode==='missing')assert.equal(r.destination.fileId,'new-file');
  }
});
test('PikPak 官网账号发生变化时不提交保存',async()=>{
  const {provider,calls}=fixture();
  await assert.rejects(()=>provider.saveChunk(parsed,{entryIds:['source'],inspectionKey:'b'.repeat(64)},async()=>{}),/账号/);
  assert.ok(!calls.includes('restore'));
});
test('只读复核按来源和云盘副本逐一对应，缺段或串用回执不能标整条已保存',async()=>{
  const {provider,calls}=fixture();
  const saved=await provider.saveChunk(parsed,{entryIds:['source'],inspectionKey:owner});
  const chunk={entryIds:['source'],receipt:saved.receipt},expectedEntries=[{id:'source'},{id:'other'}];
  const verify=chunks=>provider.verifySavedRow(parsed,{chunks,expectedEntries});
  assert.equal((await verify([chunk])).status,'partial');
  assert.notEqual((await verify([chunk,{entryIds:['other'],receipt:saved.receipt}])).status,'confirmed');
  assert.notEqual((await verify([chunk,{entryIds:['other'],receipt:{...saved.receipt,expectedIds:['other']}}])).status,'confirmed');
  assert.equal((await provider.verifySavedRow(parsed,{chunks:[chunk],expectedEntries:[{id:'source'}]})).status,'confirmed');
  assert.equal(calls.filter(x=>x==='restore').length,1);
});
test('组内从可信的真实 ID 构造官网定位链接，不把组目录或外部地址当作保存位置',()=>{
  assert.equal(typeof loc.pikpakLocation,'function','缺少组内实际位置显示');
  const row={platform:'pikpak',mode:'cloud',dirPath:'/组/名称'};
  assert.match(loc.pikpakLocation(row).label,/官网默认/);assert.equal(loc.pikpakLocation(row).path,'');
  row.destination={mode:'pikpak-default',path:'/来自分享',parentId:'folder',fileId:'copy',url:'https://evil.test/'};
  assert.equal(loc.pikpakLocation(row).url,'https://mypikpak.com/drive/recent/folder?action=highlight_files&file_ids=copy');
  assert.equal(loc.pikpakLocation(row).path,'/来自分享');assert.equal(loc.pikpakLocation({...row,mode:'local'}),null);
});
test('官网登录态已到但分享仍在加载时不提前扫描，云盘目录组件稍后就绪仍可查实际位置',async()=>{
  const user={userId:'test-user'},share={data:{share_status:''}},maps=new Map([['share',share],['userInfo',user]]);
  const ctx={document:{getElementById:()=>({__vue_app__:{config:{globalProperties:{$pinia:{_s:maps}}}}})},
    location:new URL('https://mypikpak.com/s/example'),setTimeout,crypto,TextEncoder,URL};
  const command=vm.runInNewContext('('+web.pikpakPageCommand.toString()+')',ctx),deadline=Date.now()+1500;
  assert.equal((await command({op:'session',shareId:'example',deadline})).code,'loading');
  share.data.share_status='OK';
  const session=await command({op:'session',shareId:'example',deadline});assert.ok(session.loggedIn);
  ctx.location=new URL('https://mypikpak.com/drive/all');
  setTimeout(()=>maps.set('file',{getFolderCrumbsFromServer:async()=>[{id:'parent',name:'默认文件夹'},{id:'copy',name:'示例'}]}),5);
  const result=await command({op:'locate',owner:session.key,fileId:'copy',parent:'parent',deadline});
  assert.ok(result.ok);assert.equal(result.parentName,'默认文件夹');assert.equal(result.path,'');
  const wrongParent=await command({op:'locate',owner:session.key,fileId:'copy',parent:'other',deadline});
  assert.equal(wrongParent.ok,false);
});
test('工作台跳转和导出采用实际位置；只有已返回文件 ID 的回执才继续只读复核',async()=>{
  const destination={mode:'pikpak-default',path:'/来自分享',fileId:'copy',parentId:'folder',url:'https://other.invalid/'};
  const row={id:'r1',platform:'pikpak',mode:'cloud',dirPath:'/不应展示',destination,chunks:[],size:{status:'complete',bytes:'1'},status:'cloud_saved'};
  const batch={id:'b',groups:[],pages:[],resources:[row]},opened=[];
  const route=createBatchRouter({browser:{runtime:{id:'test'},tabs:{create:async t=>opened.push(t.url)}},store:{getBatch:async()=>batch},runner:{},scanner:{}});
  const sender={id:'test',url:'chrome-extension://test/batch/manager.html'};
  await route({type:'batch.jump',target:'destination',resourceId:'r1',batchId:'b'},sender);
  assert.equal(opened[0],'https://mypikpak.com/drive/recent/folder?action=highlight_files&file_ids=copy');
  const report=await route({type:'batch.export',batchId:'b'},sender);
  assert.equal(report.report.resources[0].dirPath,'/来自分享');
  assert.ok(!JSON.stringify(report.report.resources[0]).includes('other.invalid'));
  const receipt={platform:'pikpak',inspectionKey:owner,expectedIds:['src'],destination};
  assert.equal(canQuerySaveReceipt('pikpak',receipt),true); assert.equal(canQuerySaveReceipt('pikpak',{...receipt,destination:{mode:'pikpak-default'}}),false);
});
test('真实页面命令：只点击正常可见的官网保存按钮，等当前这次结果，不把旧成功或别的来源当完成',async()=>{
  assert.equal(typeof web.pikpakPageCommand,'function','缺少官网保存动作');
  for(const mode of ['success','old','different']){
    let writes=0;
    const source={id:'source',name:'示例.mp4',size:'460577049',kind:'drive#file'};
    const share={data:{share_status:'OK',file_num:'1',next_page_token:'',files:[source]},curDirFiles:[source],selectedIds:[],restoreCache:{},
      restoreResult:{status:mode==='old'?'SUCCEED':'UNKNOWN'},setSelectedIds(ids){this.selectedIds=ids;}};
    const user={userId:'test-user'},maps=new Map([['share',share],['userInfo',user]]);
    const button={textContent:'保存选中文件到我的 PikPak',classList:{contains:()=>false},disabled:false,isConnected:true,
      getAttribute:()=>null,getClientRects:()=>[{}],click(){writes++;setTimeout(()=>{share.restoreCache={savedIds:[mode==='different'?'other':'source']};share.restoreResult={status:'SUCCEED',parentId:'folder',fileIds:['copy']};},1);}};
    const document={getElementById:()=>({__vue_app__:{config:{globalProperties:{$pinia:{_s:maps}}}}}),querySelectorAll:()=>[button]};
    const ctx={document,location:new URL('https://mypikpak.com/s/example'),setTimeout,clearTimeout,crypto,TextEncoder,URL,
      getComputedStyle:()=>({display:'block',visibility:'visible'}),performance:{getEntriesByType:()=>[]}};
    const command=vm.runInNewContext('('+web.pikpakPageCommand.toString()+')',ctx),deadline=Date.now()+700;
    const session=await command({op:'session',shareId:'example',deadline});
    const args={owner:session.key,shareId:'example',ids:['source'],deadline};
    const prepared=await command({...args,op:'prepare'});const result=prepared.ok?await command({...args,op:'restore'}):prepared;
    assert.equal(writes,mode==='old'?0:1);assert.equal(result.ok,mode==='success');if(result.ok)assert.equal(result.copies[0],'copy');
  }
});
