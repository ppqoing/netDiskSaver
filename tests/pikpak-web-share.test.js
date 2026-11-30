import test from 'node:test';
import assert from 'node:assert/strict';

// 按官网返回的索引式 JSON 制作最小样本；正文外的文件名和口令绝不能出现在结果里。
function sample({status='OK',files=[['a','a.bin','drive#file','460577049']],count=String(files.length),cursor='',path='/s/sample'}={}) {
  const table=[]; const add=v=>(table.push(v),table.length-1);
  const wrap=(obj)=>Object.fromEntries(Object.entries(obj).map(([k,v])=>[k,add(v)]));
  table.push(['ShallowReactive',1],{},['Reactive',3],{share:4}, {data:5}, {});
  table[1]={path:add(path),pinia:2,side:add({unrelated:'广告名字'})};
  table[5]=wrap({share_status:status,title:'分享标题',file_num:count,next_page_token:cursor,pass_code_token:'不得回传'});
  table[5].files=add(files.map(([id,name,kind,size])=>add(wrap({id,name,kind,size}))));
  return '<script type="application/json" data-nuxt-data="nuxt-app" id="__NUXT_DATA__">'+JSON.stringify(table)+'</script>';
}
const parsed={platform:'pikpak',shareId:'sample',pwd:''};
// 真实目录首屏用 dirs 和以真实父 ID 为键的 detail；网址中的导航标识不同。
function folderSample(path='/s/sample/opaque',parent='dir',withDetail=true) {
  const html=sample({path,files:[['dir','目录','drive#folder','0']]});
  const raw=html.match(/>(\[.*\])<\/script>/)[1],rows=JSON.parse(raw),add=v=>(rows.push(v),rows.length-1);
  const item=obj=>add(Object.fromEntries(Object.entries(obj).map(([k,v])=>[k,add(v)])));
  rows[4].dirs=add([item({id:'dir',name:'精确目录',parent_id:''})]);
  const children=['10','30','20','40'].map((size,i)=>item({id:'child'+i,parent_id:parent,name:'分卷'+i,kind:'drive#file',size}));
  rows[4].detail=add(withDetail?{dir:add({share_status:add('OK'),files:add(children),next_page_token:add('')})}:{});
  return html.replace(raw,JSON.stringify(rows));
}
test('公开目录链接校验显示该目录四个文件的大小；无证据不回退成整个分享可用',async t=>{
  const {inspectAvailability}=await import('../api/pikpak.js'),target={...parsed,folderPath:'opaque'},urls=[];
  let html=folderSample();
  t.mock.method(globalThis,'fetch',async url=>{urls.push(String(url));return new Response(html,{headers:{'Content-Type':'text/html'}});});
  const result=await inspectAvailability(target);
  assert.equal(result.status,'valid');assert.equal(result.title,'精确目录');assert.equal(result.count,4);
  assert.equal(result.size.bytes,'100');assert.equal(result.size.status,'complete');
  for(const page of [folderSample('/s/sample/other'),folderSample(undefined,'other'),folderSample(undefined,'dir',false)]){
    html=page;assert.equal((await inspectAvailability(target)).status,'unconfirmed');
  }
  assert.deepEqual(urls,Array(4).fill('https://mypikpak.com/s/sample/opaque'));
});
async function reader(){const api=await import('../api/pikpak-public.js').catch(()=>({}));assert.equal(typeof api.readPikpakPublicShare,'function','缺少官网公开分享读取器');return api.readPikpakPublicShare;}
test('PikPak 官网单文件无需登录即可核对精确字节；不同分享或未获准的清单不用作证据',async t=>{
  const read=await reader();let html=sample(),n=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{n++;assert.equal(new URL(url).origin,'https://mypikpak.com');assert.equal(options.credentials,'omit');assert.equal(options.method||'GET','GET'); return new Response(html,{headers:{'Content-Type':'text/html'}});});
  const found=await read(parsed);assert.equal(found.status,'valid');assert.equal(found.size.bytes,'460577049');assert.equal(found.size.status,'complete');assert.equal(found.count,1);assert.ok(!JSON.stringify(found).includes('不得回传'));
  html=sample({path:'/s/sample-other'});assert.equal((await read(parsed)).status,'unconfirmed');
  html=sample({status:'PASS_CODE_EMPTY'});assert.equal((await read(parsed)).status,'missing_code');
  html=sample({status:'PASS_CODE_ERROR'});assert.equal((await read({...parsed,pwd:'bad'})).status,'incorrect_code');
  html=sample({status:'DELETED'});assert.equal((await read(parsed)).status,'unavailable');
  html=sample({status:'CHECKING'});assert.equal((await read(parsed)).ok,false);
  await read({...parsed,shareId:'../evil'});assert.equal(n,6);
});
test('PikPak 分页、文件夹、重复文件和页面异常不误报完整大小，零字节仍是零',async t=>{
  const read=await reader();let html;
  t.mock.method(globalThis,'fetch',async()=>new Response(html,{headers:{'Content-Type':'text/html'}}));
  for(const config of [{count:'3',cursor:'next'},{count:'2'},{files:[['a','目录','drive#folder','0']]},{files:[['a','a','drive#file','1'],['a','a','drive#file','1']]}]){
    html=sample(config);const r=await read(parsed);assert.notEqual(r.size?.status,'complete');
  }
  html=sample({files:[['z','零','drive#file','0']]});const r=await read(parsed);assert.equal(r.size.bytes,'0');assert.equal(r.size.status,'complete');
  html='<html>只有页面外壳</html>';assert.equal((await read(parsed)).status,'unconfirmed');
});
test('快存校验优先使用公开官网清单，不读取扩展账号或尝试刷新登录',async t=>{
  const {inspectAvailability}=await import('../api/pikpak.js');
  const old=globalThis.chrome;globalThis.chrome={storage:{local:{get:async()=>{throw Error('不应读取登录快照');}}}};
  t.after(()=>{globalThis.chrome=old;});
  t.mock.method(globalThis,'fetch',async(url)=>{assert.equal(new URL(url).hostname,'mypikpak.com');return new Response(sample(),{headers:{'Content-Type':'text/html'}});});
  assert.equal((await inspectAvailability(parsed)).size.bytes,'460577049');
});
test('官网返回下载内容时立即取消响应正文，不读取分享中的文件',async t=>{
  const read=await reader();let cancelled=false;
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{'content-type':'application/octet-stream'}}));
  assert.equal((await read(parsed)).status,'unconfirmed');assert.equal(cancelled,true);
});
test('正常的 PikPak 文件夹重定向可继续只读检查；不同分享及异站不能继续检查或关闭',async()=>{
  const {readSharePage}=await import('../workbench/share-validation.js');
  for(const [target,good] of [['https://mypikpak.com/s/sample/folder_1',true],['https://mypikpak.com/s/sample2/folder_1',false],['https://other.test/s/sample',false]]){
    let checked=0,closed=0;
    const api={tabs:{get:async()=>({id:7,url:target}),sendMessage:async()=>{checked++;return {ok:true,status:'valid',title:'文件'};},remove:async()=>{closed++;}}};
    const result=await readSharePage(parsed,api,async()=>({id:7}));
    assert.equal(result.status,good?'valid':'unconfirmed');assert.equal(checked,good?1:0);assert.equal(closed,good?1:0);
  }
});
