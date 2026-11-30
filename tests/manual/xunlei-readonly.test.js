import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import puppeteer from 'puppeteer-core';

// 可选真人官网只读冒烟：全新 Edge 配置，不登录、不转存。分享地址由调用者提供，输出不包含提取码或文件名。
const address=process.env.XUNLEI_READONLY_SHARE;
test('迅雷官网公开分享能从已加载的扩展读取文件清单', {skip:!address,timeout:65000},async t=>{
  const url=new URL(address);assert.equal(url.origin,'https://pan.xunlei.com');assert.match(url.pathname,/^\/s\/[\w-]+$/);
  const profile=await mkdtemp(join(tmpdir(),'netdisk-xunlei-readonly-')); let browser;
  try {
    browser=await puppeteer.launch({browser:'chrome',headless:true,pipe:true,userDataDir:profile,enableExtensions:[process.env.XUNLEI_TEST_EXTENSION_DIR || resolve(import.meta.dirname,'../..')],
      executablePath:process.env.EDGE_BIN || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',protocolTimeout:45000});
    t.diagnostic('只读测试 Edge PID='+browser.process().pid+'；临时配置='+profile+'；启动='+new Date().toISOString());
    const target=await browser.waitForTarget(t=>t.type()==='service_worker' && t.url().endsWith('/background.js'),{timeout:14000});
    const admin=await browser.newPage();await admin.goto('chrome-extension://'+new URL(target.url()).hostname+'/options/settings.html');
    const meta=await admin.evaluate(async address=>{
      const u=new URL(address),parsed={platform:'xunlei',shareId:u.pathname.slice(3),pwd:u.searchParams.get('pwd') || ''};
      const {createXunleiPageBridge}=await import(chrome.runtime.getURL('api/xunlei-page.js'));
      const read=createXunleiPageBridge(chrome,options=>chrome.tabs.create(options),{readyMs:22000});
      return read(parsed,async(call,session)=>{
        const page=await call('share',{pwd:parsed.pwd,owner:session.key});
        return {guest:!session.loggedIn,firstPage:page.items.length,hasNext:!!page.nextCursor,
          knownSizeFiles:page.items.filter(f=>f.kind==='file' && f.bytes!==null).length,
          bytes:page.items.reduce((sum,f)=>sum+BigInt(f.bytes || 0),0n).toString()};
      });
    },address);
    t.diagnostic(JSON.stringify(meta));assert.equal(meta.guest,true);assert.ok(meta.firstPage>0);
    if(process.env.XUNLEI_EXPECTED_COUNT){assert.equal(meta.firstPage,Number(process.env.XUNLEI_EXPECTED_COUNT));assert.equal(meta.hasNext,false);}
  } finally {
    try {await browser?.close();} finally {await rm(profile,{recursive:true,force:true,maxRetries:3});}
  }
});
