import test from 'node:test';
import assert from 'node:assert/strict';
import {launchFixture} from './helpers/batch-browser.js';

test('Edge 组名派生目录；缺码与网盘筛选同时生效，日志位于列表和操作之前', {timeout:45000},async t=>{
  const env=await launchFixture(t,{edge:true,root:process.env.NETDISK_TEST_EXTENSION_DIR}), page=await env.browser.newPage();
  await page.goto(env.origin+'/batch/manager.html');
  const id=await page.evaluate(async()=>{
    const {createBatch,addExtraction}=await import('./model.js'),{createBatchStore}=await import('./store.js');
    let batch=createBatch({windowId:7,tabs:[{id:1,url:'https://fixture.test/a',title:'合集第一期'},{id:2,url:'https://fixture.test/b',title:'其他'}],names:['合集']});
    for (const [index,p] of batch.pages.entries()) batch=addExtraction(batch,p.id,{url:p.url,title:p.title,
      links:[{url:'https://pan.xunlei.com/s/test'+index},{url:'https://mypikpak.com/s/test'+index}]},['合集']);
    batch.resources.forEach((r,i)=>r.validation={status:i===0 || i===3 ? 'missing_code':'valid'});
    await createBatchStore().putBatch(batch);return batch.id;
  });
  await page.goto(env.origin+'/batch/manager.html?batchId='+id); await page.waitForSelector('.resource-card');
  assert.equal(await page.$('input[name=dirPath]'),null);
  assert.equal(await page.$eval('.group-fields input[name=name]',e=>e.value),'合集');
  assert.equal(await page.$$eval('.group-missing-code',els=>els.length),2);
  assert.ok(await page.$eval('#log-panel',el=>!!(el.compareDocumentPosition(document.querySelector('.scope-card')) & Node.DOCUMENT_POSITION_FOLLOWING)));
  await page.select('#filter','missing_code'); await page.select('#platform-filter','xunlei');
  assert.equal(await page.$$eval('.resource-group',els=>els.length),1);
  assert.equal(await page.$$eval('.resource-card',els=>els.length),1);
  assert.match(await page.$eval('.link-meta',e=>e.textContent),/迅雷.*缺提取码/);
  await page.select('#platform-filter','other');
  assert.equal(await page.$$eval('.resource-group',els=>els.length),0);
});

test('设置导入合并名称，下一次扫描匹配；导出不含账号或文件权限', {timeout:45000},async t=>{
  const env=await launchFixture(t,{edge:true,root:process.env.NETDISK_TEST_EXTENSION_DIR,html:'<title>摄影合集 12 月</title><article>https://pan.quark.cn/s/fixture</article>'});
  await env.worker.evaluate(()=>chrome.storage.local.set({resourceNames:['原名'],settings:{token:'不应导出'}}));
  const page=await env.browser.newPage();await page.goto(env.origin+'/options/settings.html');
  page.setDefaultTimeout(5500);
  page.on('pageerror',error=>t.diagnostic('设置页面错误：'+error.message));
  await page.waitForFunction(()=>typeof document.querySelector('#config-file')?.onchange==='function');
  await page.$eval('#config-file',input=>{
    const dt=new DataTransfer(), doc={format:'netdisk-saver-preferences',version:1,settings:{rootPath:'/自选'},resourceNames:['摄影合集','原名']};
    dt.items.add(new File([JSON.stringify(doc)],'配置.json',{type:'application/json'})); input.files=dt.files;input.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(()=>document.querySelector('#config-result').textContent.length>0,{polling:75,timeout:4000});
  assert.match(await page.$eval('#config-result',el=>el.textContent),/2 个/);
  assert.equal(await page.$eval('#rootpath',e=>e.value),'/自选');
  await page.evaluate(()=>{URL.createObjectURL=blob=>{window.exported=blob.text();return 'blob:test';};HTMLAnchorElement.prototype.click=()=>{};});
  await page.click('#config-export');await page.waitForFunction(()=>!!window.exported);
  const exported=JSON.parse(await page.evaluate(()=>window.exported));assert.deepEqual(exported.resourceNames,['原名','摄影合集']);assert.deepEqual(exported.settings,{rootPath:'/自选'});
  const source=await env.browser.newPage();await source.goto(env.baseUrl);
  const windowId=await env.worker.evaluate(async url=>(await chrome.tabs.query({url}))[0].windowId,source.url());
  await page.bringToFront(); await page.goto(env.origin+'/batch/manager.html?windowId='+windowId);await page.waitForSelector('#create-batch:enabled'); await page.click('#create-batch');
  await page.waitForSelector('#scan:enabled');await page.click('#scan');await page.waitForSelector('.resource-card').catch(async error=>{t.diagnostic(await page.$eval('#activity-log',e=>e.textContent));throw error;});
  const card=await page.$eval('.resource-card',e=>({path:e.querySelector('.destination-path').textContent,name:e.closest('.resource-group').querySelector('input[name=name]').value}));
  assert.equal(card.name,'摄影合集');assert.match(card.path,/\/自选\/\d{4}-\d\d-\d\d\/摄影合集/);
});
