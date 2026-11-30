import test from 'node:test';
import assert from 'node:assert/strict';
import {installPlatformMock,makeSnapshot} from './helpers/platform-mock.js';
import '../lib/auth-session.js';
import * as pikpak from '../api/pikpak.js';

// 替代远程盘而非转存逻辑；统计任意业务 POST，以免测试把某个尚未核实的接口名当作规范。
function setup(t,mode){
  const original=globalThis.chrome;const {storage}=installPlatformMock('pikpak',makeSnapshot('pikpak'));t.after(()=>{globalThis.chrome=original;});
  const calls=[],disk=new Map([['',[{id:'target',name:'资源',kind:'drive#folder'}]],['target',[]]]);
  const part={id:'source',name:'测试.bin',kind:'drive#file',size:'460577049'};
  // 混合分享包含一个已到达文件和一个缺少的文件；记录实际提交的来源 ID 来发现重复提交。
  const files=mode==='mixed'?[part,{...part,id:'second',name:'另一份.bin'}]:[part];
  if(['existing','mixed','different-size'].includes(mode))disk.set('target',[{...part,id:'copy',parent_id:'target',size:mode==='different-size'?'7':part.size}]);
  t.mock.method(globalThis,'fetch',async(address,op={})=>{
    const u=new URL(address),path=u.pathname,method=op.method||'GET';calls.push({path,method});
    if(path==='/drive/v1/share')return Response.json({share_status:'OK',file_num:String(files.length),files,next_page_token:''});
    if(path==='/drive/v1/share/detail')return Response.json({share_status:'OK',files,next_page_token:''});
    if(path==='/drive/v1/files'&&method==='GET'){
      const parent=u.searchParams.get('parent_id')||'';
      if(mode==='collision'&&!parent&&!u.searchParams.get('page_token'))return Response.json({files:disk.get(''),next_page_token:'next'});
      if(mode==='collision'&&!parent)return Response.json({files:[{id:'other',name:'资源',kind:'drive#folder'}],next_page_token:''});
      return Response.json({files:disk.get(parent)||[],next_page_token:''});
    }
    if(path.includes('/share')&&method==='POST'){
      const ids=JSON.parse(op.body).file_ids;calls.at(-1).ids=ids;
      if(mode==='mixed')disk.get('target').push(...files.filter(f=>ids.includes(f.id)).map(f=>({...f,id:'saved-'+f.id,parent_id:'target'})));
      if(mode==='challenge')return Response.json({error_code:9,error:'captcha_required'});
      if(mode==='arrived'||mode==='lost-arrived')disk.set('target',[{...part,id:'copy',parent_id:'target'}]);
      if(mode==='lost-arrived'||mode==='lost')throw Error('connection reset');
      return Response.json({restore_status:'RESTORE_COMPLETE',file_id:'target',restore_task_id:'trace',params:{total_count:'1'}});
    }
    throw Error('不应发送此额外请求');
  });
  return {parsed:{platform:'pikpak',shareId:'sample',pwd:''},calls,storage};
}
test('PikPak 目标目录跨页出现同名歧义时不创建、不转存',async t=>{
  const {parsed,calls}=setup(t,'collision');
  await assert.rejects(()=>pikpak.saveOne(parsed,'/资源'),/歧义|重名/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
});
test('目标已有同名等大文件时无需提交；同名但大小不符时不覆盖、不误报',async t=>{
  for(const mode of ['existing','different-size'])await t.test(mode,async t=>{
    const {parsed,calls}=setup(t,mode);
    const result=await pikpak.saveOne(parsed,'/资源').catch(error=>({ok:false,message:error.message}));
    assert.equal(result.ok,mode==='existing');assert.equal(calls.filter(c=>c.method==='POST').length,0);
    if(!result.ok)assert.match(result.message,/同名|冲突/);
  });
});
test('多个顶层文件混合时仅提交目标目录缺少的 ID，最后核对全部文件',async t=>{
  const {parsed,calls}=setup(t,'mixed');const result=await pikpak.saveOne(parsed,'/资源');
  assert.deepEqual(calls.filter(c=>c.method==='POST').map(c=>c.ids),[['second']]);
  assert.equal(result.ok,true);assert.equal(result.count,2);
});
test('PikPak 保存遇到网页验证不模拟验证、不重发写入',async t=>{
  const {parsed,calls}=setup(t,'challenge');
  await pikpak.saveOne(parsed,'/资源').catch(()=>{});
  assert.equal(calls.filter(c=>c.method==='POST').length,1);assert.ok(!calls.some(c=>c.path.includes('captcha')));
});
for(const mode of ['arrived','lost-arrived','lost','not-arrived'])test('PikPak 保存按实际目标文件给出结果：'+mode,async t=>{
  const {parsed,calls}=setup(t,mode);
  const result=await pikpak.saveOne(parsed,'/资源').catch(()=>({ok:false}));
  assert.equal(result.ok,mode==='arrived'||mode==='lost-arrived');
  if(!result.ok){assert.equal(result.pending,true);assert.equal(result.retrySafe,false);}
  assert.equal(calls.filter(c=>c.method==='POST').length,1);
});
