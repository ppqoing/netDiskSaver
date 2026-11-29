import test from 'node:test';
import assert from 'node:assert/strict';

// 只替代远端响应，验证真实客户端不会登录、枚举口令或转存。
test('迅雷和 PikPak 使用官方分享元数据，准确区分公开、缺码、错码、失效及验证限制',async t=>{
  const api=await import('../api/public-share.js').catch(()=>({}));
  assert.equal(typeof api.inspectPublicShare,'function','缺少只读公开分享校验');
  let payload, expected, pwd;
  t.mock.method(globalThis,'fetch',async (address,opts)=>{
    const url=new URL(address);
    assert.equal(url.origin,expected); assert.equal(url.pathname,'/drive/v1/share');
    assert.equal(url.searchParams.get('share_id'),'sample'); assert.equal(url.searchParams.get('pass_code'),pwd);
    assert.equal(opts.method || 'GET','GET'); assert.equal(opts.credentials,'omit');
    return new Response(JSON.stringify(payload));
  });
  for (const [platform,origin] of [['xunlei','https://api-pan.xunlei.com'],['pikpak','https://api-drive.mypikpak.com']]) {
    expected=origin;
    for (const [body,code,status] of [
      [{share_status:'OK',share_title:'摄影.zip',file_count:1,total_size:'512'},'','valid'],
      [{share_status:'PASS_CODE_EMPTY'},'','missing_code'],[{share_status:'PASS_CODE_ERROR'},'bad1','incorrect_code'],
      [{share_status:'DELETED'},'','unavailable'],[{error:'captcha_required'},'','unconfirmed'],
      [{error:'unauthenticated'},'','login_required'],[{},'','unconfirmed']]) {
      payload=body; pwd=code; const result=await api.inspectPublicShare({platform,shareId:'sample',pwd});
      assert.equal(result.status,status); assert.equal(result.ok,status==='valid');
      if(result.ok) {assert.equal(result.title,'摄影.zip');assert.equal(result.size.bytes,'512');}
    }
  }
});
test('无密码不等于缺码；百度和夸克只按平台明确的密码证据分类',async()=>{
  const v=await import('../api/public-share.js').catch(()=>({}));
  assert.equal(typeof v.availabilityIssue,'function','缺少可用性原因分类');
  for (const [text,pwd,status] of [['该分享需要提取码','','missing_code'],['提取码错误','1234','incorrect_code'],
    ['链接失效或提取码错误','','unconfirmed'],['HTTP 429','','unconfirmed'],['access_token_expired','','login_required'],['请登录后查看','','login_required'],['分享已取消','','unavailable']])
    assert.equal(v.availabilityIssue(text,pwd).status,status);
});
// 迅雷实机页面使用 file_num；跨页或含子目录时不能把第一页已知字节冒充全部。
test('迅雷完整两分卷显示真实总大小，有下一页时只显示已知部分或未知',async t=>{
  const {inspectPublicShare}=await import('../api/public-share.js');
  const files=[{id:'A',kind:'drive#file',name:'卷.001',size:'100'},{id:'B',kind:'drive#file',name:'卷.002',size:'64'}];
  let data={share_status:'OK',file_num:'2',next_page_token:'',files};
  t.mock.method(globalThis,'fetch',async()=>Response.json(data));
  const link={platform:'xunlei',shareId:'sample',pwd:'1234'}, result=await inspectPublicShare(link);
  assert.equal(result.size.status,'complete');assert.equal(result.size.bytes,'164');assert.equal(result.count,2);
  data={...data,file_num:'3',next_page_token:'next'}; const next=await inspectPublicShare(link);
  assert.equal(next.count,3);assert.notEqual(next.size.status,'complete');
});
test('公开接口不能确认时仅读取官方页面，临时页不抢焦点，用户接管后不关闭',async()=>{
  const api=await import('../workbench/share-validation.js').catch(()=>({}));
  assert.equal(typeof api.readSharePage,'function','缺少官方网页只读校验');
  const url='https://pan.xunlei.com/s/sample?pwd=abcd';
  for (const focused of [false,true]) {
    const gone=[], browser={tabs:{async get(id){return {id,url,active:focused};},async sendMessage(_id,m){
      assert.equal(m.shareId,'sample'); return {status:'valid',ok:true,title:'样本文件',message:'链接可用'};
    },async remove(id){gone.push(id);}}};
    const result=await api.readSharePage({platform:'xunlei',shareId:'sample',pwd:'abcd'},browser,async args=>{
      assert.deepEqual(args,{url,active:false});return {id:22};});
    assert.equal(result.title,'样本文件');assert.deepEqual(gone,focused?[]:[22]);
  }
});
test('官方页面消息不返回也必须结束校验并释放临时页',async()=>{
  const {readSharePage}=await import('../workbench/share-validation.js');
  let removed=0;
  const browser={tabs:{get:async()=>({id:1,url:'https://pan.xunlei.com/s/test',active:false}),sendMessage:()=>new Promise(()=>{}),remove:async()=>{removed++;}}};
  const result=await Promise.race([readSharePage({platform:'xunlei',shareId:'test'},browser,async()=>({id:1}),30),new Promise(r=>setTimeout(()=>r({status:'卡住'}),120))]);
  assert.equal(result.status,'unconfirmed');assert.equal(removed,1);
});
