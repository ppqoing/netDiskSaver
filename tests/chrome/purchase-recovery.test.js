import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 用旧批次快照走正式按钮消息：一次恢复包含可安全重试、已付补扫及待核对三类。
test('Edge 旧警告批次仅重试未获授权项，已解锁只提取，有授权未解锁不重买', {timeout:45000}, async t => {
  const paid=new Set(['802','804']), submissions=[], loads=new Map(); // 本机服务器保留可审计的实际请求。
  const env=await launchFixture(t,{edge:true,root:process.env.PURCHASE_TEST_EXTENSION_DIR,handleRequest(req,res){
    if (req.method==='POST') {
      let body=''; req.on('data',part=>{body+=part;}); req.on('end',()=>{
        const tid=new URLSearchParams(body).get('tid'); submissions.push(tid); paid.add(tid);
        res.writeHead(200,{'Content-Type':'application/json'}); res.end('{"message":"购买成功"}');
      }); return;
    }
    const tid=req.url.match(/thread-(\d+)/)?.[1] || '0';
    loads.set(tid,(loads.get(tid)||0)+1);
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><title>恢复 ${tid}</title><article>${paid.has(tid)
      ? `<a href="https://pan.baidu.com/s/1recover${tid}?pwd=ab12">下载</a>`
      : `<a class="jnpar-buybtn" href="/jnpar_pansell-pay.html?tid=${tid}">点击购买</a>`}</article><script>
      document.querySelector('.jnpar-buybtn')?.addEventListener('click',event=>{
        event.preventDefault(); const dialog=document.createElement('div'); dialog.id='fwin_content_jnpar_pay_win1';
        dialog.innerHTML='<form id="jnpar_pay_win1form" method="post" action="/plugin.php?id=jnpar_pansell:pay"><input name="tid" value="${tid}"><button type="submit" name="submit">购买</button></form>';
        document.body.append(dialog); dialog.querySelector('form').onsubmit=async event=>{
          event.preventDefault(); const result=await(await fetch(event.target.action,{method:'POST',body:new URLSearchParams(new FormData(event.target))})).json();
          dialog.insertAdjacentHTML('beforeend','<div class="alert_info">'+result.message+'</div>');
        };
      });</script>`);
  }});
  const manager=await env.browser.newPage(); await manager.goto(env.origin+'/batch/manager.html');
  const context=await manager.evaluate(async base=>{
    const window=await chrome.windows.create({url:'about:blank',focused:false});
    const tabs=[]; for (const tid of ['801','802','803','804']) tabs.push(await chrome.tabs.create({windowId:window.id,url:base+'/thread-'+tid+'-1-1.html',active:false}));
    for(let i=0;i<100;i++) {
      if((await Promise.all(tabs.map(tab=>chrome.tabs.get(tab.id)))).every(tab=>tab.status==='complete')) break;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    const {createBatch}=await import('./model.js'),{createBatchStore}=await import('./store.js');
    const batch=createBatch({windowId:window.id,tabs,settings:{delaySeconds:0}});
    batch.mode='purchase'; batch.status='completed';
    batch.pages.forEach((page,i)=>{
      page.status='needs_attention'; page.purchaseRequired=true;
      page.purchase={state:i===3?'done':'unknown',token:'old-'+i,deadlineAt:Date.now()-1000};
      if(i>0) page.purchase.submittedAt='2026-11-22T00:00:00Z';
      if(i===3) page.scanIssue='purchase_extract_failed';
    });
    await createBatchStore().putBatch(batch);
    return {batchId:batch.id,windowId:window.id,tabId:tabs[0].id};
  },env.baseUrl);
  const reply=await manager.evaluate(value=>chrome.runtime.sendMessage({type:'batch.command',batchId:value.batchId,command:'start',mode:'purchase',confirmPurchase:true,windowId:value.windowId}),context);
  assert.equal(reply.ok,true,reply.message);
  await manager.waitForFunction(async id=>(await chrome.runtime.sendMessage({type:'batch.get',batchId:id})).batch.status==='completed',{timeout:20000},context.batchId);
  const batch=await manager.evaluate(async id=>(await chrome.runtime.sendMessage({type:'batch.get',batchId:id})).batch,context.batchId);
  assert.deepEqual(submissions,['801']);
  assert.deepEqual(batch.pages.map(page=>page.purchase.state),['done','done','unknown','done']);
  assert.equal(batch.resources.length,3);
  assert.ok(batch.resources.every(row=>row.pwd==='ab12'));
  assert.ok(loads.get('801')>=3,'安全重试需先刷新清理旧文档，再购买并刷新提取');
  // 旧文档回报即使迟到也不能改变新令牌；这里只发送测试扩展消息，不执行任何页面点击。
  const stale=await manager.evaluate(async value=>{
    const {createBatchStore}=await import('./store.js'); const stored=await createBatchStore().getBatch(value.batchId);
    return {token:stored.pages[0].purchase.token,previous:stored.pages[0].previousPurchase?.token};
  },context);
  assert.notEqual(stale.token,'old-0'); assert.equal(stale.previous,'old-0');
});
