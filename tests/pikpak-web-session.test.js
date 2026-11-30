import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

// 单独模拟官网与浏览器传输边界；验证返回的是对当前登录账号的判断，不是旧的扩展快照。
async function bridge(userId,overrides={}){
  const {createPikpakSessionReader}=await import('../api/pikpak-session.js').catch(()=>({}));
  assert.equal(typeof createPikpakSessionReader,'function','缺少 PikPak 官网会话读取器');
  const profile=overrides.profile||'https://mypikpak.com/drive/all',opened=[],closed=[];
  const browser={tabs:{get:async()=>({id:42,url:profile,active:!!overrides.active,incognito:!!overrides.private}),remove:async id=>{closed.push(id);}},
    scripting:{executeScript:async({func,target,world})=>{
      assert.equal(target.tabId,42);assert.deepEqual(target.frameIds,[0]);assert.equal(world,'MAIN');
      const user={userId};Object.defineProperty(user,'accessToken',{get(){throw Error('禁止读取凭据');}});
      const el={__vue_app__:{config:{globalProperties:{$pinia:{_s:new Map([['userInfo',user]])}}}}};
      const result=await vm.runInNewContext('('+func.toString()+')()', {location:new URL(profile),document:{getElementById:()=>el},crypto,TextEncoder});
      return [{frameId:0,result}];}}};
  return {read:createPikpakSessionReader(browser,async options=>{opened.push(options);return{id:42};},{readyMs:1500}),opened,closed};
}
test('官网会话识别访客和真实账号，只返回账号指纹，测试页不抢焦点',async()=>{
  const guest=await bridge(''),a=await bridge('private-user'),b=await bridge('other');
  assert.equal((await guest.read()).reason,'login_required');
  const who=await a.read();assert.equal(who.ok,true);assert.match(who.key,/^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(who).includes('private-user'));assert.notEqual((await b.read()).key,who.key);
  assert.deepEqual(a.opened,[{url:'https://mypikpak.com/drive/all',active:false}]);assert.deepEqual(a.closed,[42]);
});
test('跳到其他地址、失去网页状态及无痕标签不会误认登录；不关闭被接管的标签',async()=>{
  for(const [id,options,expected] of [['a',{profile:'https://other.test/drive/all'},[]],['b',{private:true},[]],[null,{active:true},[]]]){
    const {read,closed}=await bridge(id,options);assert.equal((await read()).ok,false);assert.deepEqual(closed,expected);
  }
});
test('访客被官网跳转到同源 /drive/login 后明确提示登录，且只关闭自己的后台页',async()=>{
  const {read,closed}=await bridge('',{profile:'https://mypikpak.com/drive/login?to=all'});
  assert.equal((await read()).reason,'login_required');assert.deepEqual(closed,[42]);
});

test('清除 PikPak 扩展缓存不会显示官网已退出，也不重新采集登录状态',async()=>{
  // 运行真实设置页点击事件；仅替换按钮、扩展消息与偏好读取。
  const nodes=new Map(),sent=[];
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,{dataset:{},addEventListener(type,listener){this[type]=listener;}});
    return nodes.get(id);
  };
  const clear=node('clear');clear.dataset.platform='pikpak';
  const document={getElementById:node,querySelectorAll:selector=>selector==='.clear-auth-btn'?[clear]:[]};
  const chrome={runtime:{async sendMessage(m){sent.push(m.type);return {ok:true};}},storage:{local:{get:async()=>({})}}};
  vm.runInNewContext(await readFile(new URL('../options/options.js',import.meta.url),'utf8'),{document,chrome,window:{addEventListener(){}},NSParser:{formatCombo:()=>''}});
  await clear.click();assert.deepEqual(sent,['clearAuth']);
  assert.match(node('pikpak-status').textContent,/不会退出官网/);assert.doesNotMatch(node('pikpak-status').textContent,/未登录/);
});
