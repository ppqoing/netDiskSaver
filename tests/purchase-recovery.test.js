import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../batch/store.js';
import { createBatch } from '../batch/model.js';
import { createBatchRunner } from '../batch/runner.js';
import { memoryBackend } from './helpers/batch-fixtures.js';

// 只替代浏览器边界，真实执行持久化、调度、旧凭据作废与提取合并。
async function runRecovery({ state='unknown', authorized=false, unlocked=false, purchaseBox, deadlineAt=Date.now()-1000 } = {}) {
  const store=createStore(memoryBackend());
  const batch=createBatch({windowId:7,tabs:[{id:1,windowId:7,url:'https://example.test/thread-801-1-1.html'}],settings:{delaySeconds:0}});
  batch.status='completed'; batch.mode='purchase';
  Object.assign(batch.pages[0],{status:'needs_attention',purchaseRequired:true,purchase:{state,token:'old-operation',deadlineAt}});
  if (authorized) batch.pages[0].purchase.submittedAt='2026-11-22T00:00:00Z';
  if (state==='done') batch.pages[0].scanIssue='purchase_extract_failed';
  await store.putBatch(batch);
  const calls=[]; // 明确区分只读扫描与购买，不能仅断言最终状态文字。
  const runner=createBatchRunner({store,providers:{},scanner:{
    async scanTab(page,{token,refresh}) {
      calls.push('scan');
      assert.equal(refresh,true,'旧警告核对需要刷新原帖，不能从旧弹窗推断当前购买结果');
      return {status:'done',token,tabId:1,extraction:{url:page.url,purchaseRequired:!unlocked,purchaseBox,links:unlocked?[{url:'https://pan.baidu.com/s/1recovered',pwd:'abcd'}]:[]}};
    },
    async purchaseTab(page,{token}) {
      calls.push('purchase');
      assert.notEqual(token,'old-operation');
      assert.equal(page.purchaseRetryFresh,true,'重新授权前需标记刷新，旧弹窗不得继续执行');
      const persisted=(await store.getBatch(batch.id)).pages[0];
      assert.equal(persisted.purchase.token,token,'新令牌先落盘，迟到的旧回报不能再授权');
      return {status:'done',token,tabId:1,extraction:{url:page.url,purchaseRequired:false,links:[{url:'https://pan.baidu.com/s/1recovered',pwd:'abcd'}]}};
    },
  }});
  await runner.start(batch.id,{mode:'purchase'});
  for (let attempt=0;attempt<500;attempt++) {
    const current=await store.getBatch(batch.id);
    if (current.status==='completed' && !runner.hasInflight(batch.id)) return {batch:current,calls};
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.fail('恢复任务未结束');
}

for (const state of ['unknown','failed']) test('再次明确购买时，过期且从未获得确认授权的 '+state+' 项先核对再安全重试',async()=>{
  const result=await runRecovery({state});
  assert.deepEqual(result.calls,['scan','purchase']);
  assert.equal(result.batch.pages[0].purchase.state,'done');
  assert.equal(result.batch.resources[0].pwd,'abcd');
});

test('旧项有确认授权但仍未解锁，只核对不重复购买',async()=>{
  const result=await runRecovery({authorized:true});
  assert.deepEqual(result.calls,['scan']);
  assert.equal(result.batch.pages[0].purchase.state,'unknown');
  assert.equal(result.batch.pages[0].status,'needs_attention');
});

test('核对旧授权时，楼主其他链接不能代替仍锁定的下载区',async()=>{
  const result=await runRecovery({authorized:true,unlocked:true,purchaseBox:'locked'});
  assert.deepEqual(result.calls,['scan']);
  assert.equal(result.batch.pages[0].purchase.state,'unknown');
  assert.equal(result.batch.pages[0].status,'needs_attention');
  assert.equal(result.batch.resources.length,0);
});

test('单组重新扫描可以用下载框证据解除旧警告，不授予第二次购买权限',async()=>{
  const store=createStore(memoryBackend());
  const batch=createBatch({windowId:7,tabs:[{id:1,windowId:7,url:'https://example.test/thread-722-1-1.html'}]});
  const page=batch.pages[0]; batch.status='completed';
  Object.assign(page,{status:'needs_attention',purchaseRequired:true,purchase:{state:'unknown',token:'prior',submittedAt:'2026-11-22T11:11:02Z'}});
  await store.putBatch(batch);
  const runner=createBatchRunner({store,providers:{},scanner:{async scanTab(source,{token,verifyPurchase}) {
    return {status:'done',token,tabId:1,extraction:{url:source.url,purchaseRequired:false,purchaseBox:verifyPurchase?'unlocked':undefined,
      links:[{url:'https://mypikpak.com/s/VPfixture722'}]}};
  },purchaseTab(){ assert.fail('单组复核不得发起购买'); }}});
  const result=await runner.scanPageNow(batch.id,page.id);
  assert.equal(result.pages[0].purchase.state,'done');
  assert.equal(result.pages[0].purchase.token,'prior');
  assert.equal(result.resources[0].platform,'pikpak');
});

for (const state of ['unknown','done']) test('旧 '+state+' 项已解锁时只补提取并消除旧警告',async()=>{
  const result=await runRecovery({state,authorized:true,unlocked:true});
  assert.deepEqual(result.calls,['scan']);
  assert.equal(result.batch.pages[0].purchase.state,'done');
  assert.equal(result.batch.pages[0].status,'done');
  assert.equal(result.batch.resources.length,1);
});

test('旧期限仍有效时不作废或重放，避免与迟到页面竞争',async()=>{
  const result=await runRecovery({deadlineAt:Date.now()+60000});
  assert.deepEqual(result.calls,[]);
  assert.equal(result.batch.pages[0].purchase.token,'old-operation');
});

// 对照第 46 组旧状态：相同原帖可以补提取，但旁边的其他链接不能代替锁定的下载框。
for (const unlocked of [false,true]) test('旧已解锁组单页重扫必须检查原帖下载框：'+unlocked, async()=>{
  const store=createStore(memoryBackend()), url='https://example.test/thread-46-1-1.html';
  const batch=createBatch({windowId:7,tabs:[{id:46,windowId:7,url}]}), page=batch.pages[0];
  Object.assign(page,{status:'needs_attention',scanIssue:'purchase_extract_failed',
    purchase:{state:'done',requiresBox:true,token:'old-receipt',submittedAt:'已有授权'}});
  batch.status='completed'; await store.putBatch(batch);
  const runner=createBatchRunner({store,providers:{},scanner:{async scanTab(source,{token,verifyPurchase}) {
    assert.equal(verifyPurchase,true);
    return {status:'done',token,tabId:46,extraction:{url:source.url,purchaseRequired:false,
      purchaseBox:unlocked?'unlocked':'locked',links:[{url:'https://pan.baidu.com/s/1only46'}]}};
  },purchaseTab(){ assert.fail('补扫不购买'); }}});
  const saved=await runner.scanPageNow(batch.id,page.id);
  assert.equal(saved.pages[0].purchase.state,'done'); assert.equal(saved.pages[0].status,unlocked?'done':'needs_attention');
  assert.equal(saved.resources.length,unlocked?1:0);
  assert.equal(saved.pages[0].scanIssue,unlocked?undefined:'purchase_extract_failed');
});
