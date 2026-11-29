import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { verifySavedDirectory } from '../batch/verify-directory.js';

// 官网样本的等价测试数据：两条不同分卷，第二页才有第二项；不使用 HAR 中任何实际标识或凭据。
const parsed={platform:'xunlei',shareId:'example',pwd:'1234'};
const part=(id,name,size,kind='drive#file')=>({id,name,size,kind,phase:'PHASE_TYPE_COMPLETE'});
const source=[part('A','卷.001','100'),part('B','卷.002','64')];
const folder=(id,name)=>part(id,name,'0','drive#folder');

// 仅隔离官网和浏览器进程；真实跨页面函数、分页、选目录、检查点及回执判断均由生产代码执行。
async function fixture(options={}) {
  const provider=await import('../api/xunlei.js').catch(()=>({}));
  const bridge=await import('../api/xunlei-page.js').catch(()=>({}));
  assert.equal(typeof provider.createXunleiProvider,'function','缺少迅雷云端适配器');
  assert.equal(typeof bridge.createXunleiPageBridge,'function','缺少官网会话桥');
  const events=[],closed=[],opened=[]; let next=10,lastUrl,view;
  const disk=new Map([['',[folder('base','网盘快存')]],['base',[]],['new',[]]]);
  const state={users:{isCheckingLogin:false,curUser:{userId:options.guest?'0':'userA'}},drive:{lists:{},all:{}},safebox:{isIn:false},share:{shareInfo:{}}};
  const store={state,getters:{},async dispatch(action,args) {
    events.push(action);
    if(action==='share/getShare') {
      assert.equal(args.params.share_id,'example');assert.equal(args.params.pass_code,'1234');
      if(options.invalid) return {share_status:'PASS_CODE_ERROR',files:[]};
      state.share.shareInfo={shareStatusName:'OK',passCodeToken:'only-inside-page'};
      return {share_status:'OK',share_title:'测试分卷',file_num:options.incomplete?'3':'2',files:[source[args.params.page_token?1:0]],next_page_token:args.params.page_token?(options.loop?'page2':''):'page2'};
    }
    if(action==='drive/getFiles') {
      const list=disk.get(args.parent_id);assert.ok(list);
      state.drive.lists[args.route]=list.map(f=>f.id);
      Object.assign(state.drive.all,Object.fromEntries(list.map(f=>[f.id,{...f,parent_id:args.parent_id}])));
      Object.assign(state.drive,{parentId:args.parent_id,hasMore:false,pageToken:''});
      return 'success';
    }
    if(action==='drive/addNewFolder') {
      assert.equal(args.parentId,'base');assert.equal(args.name,'资源');
      const f={...folder('new','资源'),parent_id:'base'}; disk.get('base').push(f);
      return {file:f};
    }
    if(action==='share/postRestore'){
      assert.deepEqual(JSON.parse(JSON.stringify(args)),{parent_id:'new',share_id:'example',pass_code_token:'only-inside-page',ancestor_ids:[],file_ids:['A','B'],specify_parent_id:true});
      disk.set('new',source.map((f,i)=>({...f,id:'copy'+i})));
      if(options.lost) throw new Error('token=SHOULD_NOT_LEAK');
      return {restore_status:'RESTORE_COMPLETE',share_status:'OK',file_id:'new',restore_task_id:'receipt',params:{total_count:'2'},...options.reply};
    }
    throw Error('非预期的官网动作：'+action);
  }};
  const browser={tabs:{onActivated:{addListener(){},removeListener(){}},async get(id){return{id,url:lastUrl,status:'complete',active:false}},async remove(id){closed.push(id)}},
    scripting:{async executeScript({func,args,target,world}){assert.equal(world,'MAIN');assert.ok(target.tabId);
      const result=await vm.runInNewContext('('+func.toString()+')(input)',{$nuxt:{$store:store},location:new URL(lastUrl),input:structuredClone(args[0]),crypto,TextEncoder,URL,Date,window:view});return [{frameId:0,result:structuredClone(result)}];}}};
  const open=async({url,active})=>{assert.equal(active,false);lastUrl=url;view={$nuxt:{$store:store},location:new URL(url)};const id=++next;opened.push(id);return{id};};
  return {api:provider.createXunleiProvider(bridge.createXunleiPageBridge(browser,open)),events,opened,closed,state,disk};
}
test('两页两个分卷仅提交一次且命中组目录，目录核对是独立的只读操作',async()=>{
  const {api,events,opened,closed,disk}=await fixture();
  assert.equal((await api.checkLogin()).ok,true);
  const info=await api.inspectShare(parsed); assert.equal(info.ok,true);assert.equal(info.size.bytes,'164');
  assert.deepEqual(info.entries.map(i=>i.id),['A','B']);assert.ok(info.inspectionKey);
  assert.equal(events.includes('drive/addNewFolder'),false);
  const options={entryIds:['A','B'],dirPath:'/网盘快存/资源',inspectionKey:info.inspectionKey};
  const saved=await api.saveChunk(parsed,options,async r=>{assert.equal(r.destination.path,options.dirPath);assert.ok(!events.includes('share/postRestore'));events.push('落盘');});
  assert.equal(saved.status,'confirmed');assert.equal(saved.confirmedCount,2);
  assert.equal(events.filter(x=>x==='share/postRestore').length,1);
  assert.ok(!JSON.stringify([info,saved]).includes('only-inside-page'));
  const row={inspectionKey:info.inspectionKey,expectedEntries:info.entries,chunks:[{entryIds:options.entryIds}]};
  assert.equal((await verifySavedDirectory(api,parsed,row,options.dirPath)).status,'confirmed');
  disk.get('new').pop();
  assert.equal((await verifySavedDirectory(api,parsed,row,options.dirPath)).status,'partial');
  assert.equal(await api.listSavedDirectory('/不存在'),null);
  assert.equal(events.filter(x=>x==='drive/addNewFolder').length,1);
  assert.equal(events.filter(x=>x==='share/postRestore').length,1);assert.deepEqual(closed,opened);
});
test('官网称有三项但两页只返回两项，整条分享不允许部分提交或建空目录',async()=>{
  const {api,events}=await fixture({incomplete:true});
  const info=await api.inspectShare(parsed);assert.equal(info.inventoryComplete,false);
  await assert.rejects(api.saveOne(parsed,'/网盘快存/资源'),/清单|数量/);
  assert.ok(!events.includes('drive/addNewFolder'));assert.ok(!events.includes('share/postRestore'));
});
test('官方临时页被改址后不执行、不关闭；业务响应悬挂也按总时限收尾',async()=>{
  const {createXunleiPageBridge}=await import('../api/xunlei-page.js');
  for(const moved of [true,false]) {
    let removed=0,actions=0;
    const tabs={get:async()=>({id:9,url:moved?'https://example.test/work':'https://pan.xunlei.com/s/example'}),remove:async()=>{removed++;}};
    const scripting={executeScript:async({args})=>args[0].op==='session'?[{result:{ok:true,key:'user',loggedIn:true}}]:(actions++,new Promise(()=>{}))};
    const run=createXunleiPageBridge({tabs,scripting},async()=>({id:9}),{readyMs:1000,callMs:2000,totalMs:50});
    const begin=Date.now();await assert.rejects(run(parsed,call=>call('list',{parent:''})));
    assert.ok(Date.now()-begin<750);assert.equal(removed,moved?0:1);assert.equal(actions,moved?0:1);
  }
});
test('回执数量、目录或业务状态不符，以及提交后断网都待核对，绝不重发',async()=>{
  for(const options of [{reply:{params:{total_count:'1'}}},{reply:{file_id:'elsewhere'}},{reply:{restore_status:'RESTORE_START'}},{lost:true}]){
    const {api,events}=await fixture(options);const out=await api.saveOne(parsed,'/网盘快存/资源',null,()=>events.push('落盘'));
    assert.equal(out.pending,true);assert.equal(out.retrySafe,false);assert.equal(events.filter(x=>x==='share/postRestore').length,1);
    assert.ok(!JSON.stringify(out).includes('SHOULD_NOT_LEAK'));
  }
});
test('未登录、错码、分页重复、选项消失、目录有歧义和换号均不得发送转存',async()=>{
  for(const scenario of ['guest','invalid','loop','missing','ambiguous','switch']){
    const {api,state,events,disk}=await fixture({[scenario]:true});
    const info=await api.inspectShare(parsed);
    if(scenario==='guest') assert.equal((await api.checkLogin()).ok,false);
    if(scenario==='switch')state.users.curUser.userId='userB';
    if(scenario==='ambiguous')disk.get('').push(folder('other','网盘快存'));
    const run=()=>api.saveChunk(parsed,{entryIds:[scenario==='missing'?'missing':'A'],dirPath:'/网盘快存/资源',inspectionKey:info.inspectionKey});
    const out=await run().catch(e=>({status:'failed',message:e.message}));assert.notEqual(out.status,'confirmed',scenario);
    assert.ok(!events.includes('share/postRestore'),scenario);assert.ok(!events.includes('drive/addNewFolder'),scenario);
  }
});
test('公开直读无法确认时，未登录也能从官网只读校验；云端转存预检则明确要求登录',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({error:'captcha_required'}));
  const {api,events}=await fixture({guest:true});
  assert.equal(typeof api.inspectAvailability,'function','缺少官网可用性回退');
  const visible=await api.inspectAvailability(parsed);
  assert.equal(visible.ok,true);assert.equal(visible.title,'测试分卷');assert.notEqual(visible.size.status,'complete');
  const cloud=await api.inspectShare(parsed);assert.equal(cloud.ok,false);assert.match(cloud.reason,/登录/);
  assert.ok(events.every(a=>a==='share/getShare'));
  const bad=await fixture({invalid:true});assert.equal((await bad.api.inspectAvailability(parsed)).status,'incorrect_code');
});
