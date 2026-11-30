import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import puppeteer from 'puppeteer-core';

// 可选的真实官网验收：加载实际扩展，使用全新匿名 Edge 配置；没有任何登录、建目录或保存操作。
const address=process.env.PIKPAK_READONLY_SHARE;
test('实际 Edge 插件只读校验 PikPak 公开分享并识别官网访客', {skip:!address,timeout:65000},async t=>{
  const requested=new URL(address);
  assert.equal(requested.origin,'https://mypikpak.com');assert.match(requested.pathname,/^\/s\/[\w-]+(?:\/[\w-]+){0,32}$/);
  const profile=await mkdtemp(join(tmpdir(),'netdisk-pikpak-readonly-'));let browser;
  try{
    browser=await puppeteer.launch({browser:'chrome',headless:true,pipe:true,userDataDir:profile,protocolTimeout:35000,
      executablePath:process.env.EDGE_BIN||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      enableExtensions:[process.env.PIKPAK_TEST_EXTENSION_DIR||resolve(import.meta.dirname,'../..')]});
    t.diagnostic('只读测试 Edge PID='+browser.process().pid+'；临时配置='+profile+'；启动='+new Date().toISOString());
    const worker=await browser.waitForTarget(t=>t.type()==='service_worker'&&t.url().endsWith('/background.js'),{timeout:15000});
    const page=await browser.newPage();await page.goto('chrome-extension://'+new URL(worker.url()).hostname+'/options/settings.html');
    const summary=await page.evaluate(async link=>{
      const result=await chrome.runtime.sendMessage({type:'validateLink',text:link});
      const {createPikpakSessionReader}=await import(chrome.runtime.getURL('api/pikpak-session.js'));
      const session=await createPikpakSessionReader(chrome,options=>chrome.tabs.create(options))();
      return {status:result.status,count:result.count,bytes:result.size?.bytes,sizeState:result.size?.status,hasName:!!result.title,guestReason:session.reason};
    },address);
    t.diagnostic(JSON.stringify(summary));assert.equal(summary.status,'valid');assert.ok(summary.hasName);
    if(process.env.PIKPAK_EXPECTED_BYTES){assert.equal(summary.bytes,process.env.PIKPAK_EXPECTED_BYTES);assert.equal(summary.sizeState,'complete');}
    if(process.env.PIKPAK_EXPECTED_COUNT)assert.equal(summary.count,Number(process.env.PIKPAK_EXPECTED_COUNT));
    assert.equal(summary.guestReason,'login_required');
    // 使用发布包与实际官网对照目录标识；不启用保存操作，同时拦截转存请求以防误触。
    const [,,shareId,...parts]=requested.pathname.split('/');
    if(parts.length){
      const guest=await browser.newPage();let writes=0;await guest.setRequestInterception(true);
      guest.on('request',q=>{if(q.method()==='POST'&&new URL(q.url()).pathname.endsWith('/share/restore')){writes++;return q.abort();}
        return ['media','image','font'].includes(q.resourceType())?q.abort():q.continue();});
      await guest.goto(address,{waitUntil:'domcontentloaded',timeout:20000});
      await guest.waitForFunction(()=>document.getElementById('__pikcloud')?.__vue_app__?.config.globalProperties.$pinia?._s.get('share')?.dirs?.length,{timeout:12000});
      const checked=await page.evaluate(async input=>{
        const {pikpakPageCommand}=await import(chrome.runtime.getURL('api/pikpak-web.js'));
        const tabs=(await chrome.tabs.query({})).filter(t=>t.url&&new URL(t.url).href===input.address);
        if(tabs.length!==1)throw Error('未定位到唯一的临时匿名分享页');
        const [{result}]=await chrome.scripting.executeScript({target:{tabId:tabs[0].id},world:'MAIN',func:pikpakPageCommand,
          args:[{op:'scope',shareId:input.shareId,folderPath:input.folderPath,deadline:Date.now()+3000}]});
        return {ok:result?.ok===true,folder:result?.folder?.kind==='folder',hasId:!!result?.folder?.id,error:result?.code};
      },{shareId,folderPath:parts.join('/'),address});
      t.diagnostic(JSON.stringify({directory:checked,restoreRequests:writes}));assert.equal(checked.ok,true,checked.error);
      assert.ok(checked.folder&&checked.hasId);assert.equal(writes,0);
    }
  }finally{try{await browser?.close();}finally{await rm(profile,{recursive:true,force:true,maxRetries:4});}}
});
