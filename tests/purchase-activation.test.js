import test from 'node:test';
import assert from 'node:assert/strict';

const module = await import('../batch/purchase-activation.js').catch(() => ({}));

// 模拟浏览器标签边界；只对外发激活行为和结束后的选中页作断言。
function fixture() {
  const tabs = [{id:1,windowId:7,url:'https://example.test/source',active:false}, {id:2,windowId:7,url:'https://example.test/old',active:true}, {id:3,windowId:7,url:'https://example.test/user',active:false}];
  const listeners = new Set(), updates = [];
  const browser = { tabs: {
    onActivated: {addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn)},
    async query(filter) { return tabs.filter(tab=>tab.windowId===filter.windowId && (!filter.active || tab.active)).map(tab=>({...tab})); },
    async get(id) { const tab=tabs.find(tab=>tab.id===id); if (!tab) throw new Error('No tab with id: ' + id); return {...tab}; },
    async update(id,patch) { updates.push([id,patch]); if (patch.active) for (const tab of tabs) tab.active=tab.id===id;
      for (const listener of listeners) listener({windowId:7,tabId:id}); return {...tabs.find(tab=>tab.id===id)}; },
  }, windows: { update() { assert.fail('不得抢窗口焦点'); } } };
  return {tabs,browser,listeners,updates};
}

test('购买临时激活只影响目标窗口，结束后恢复原活动标签并移除监听', async () => {
  assert.equal(typeof module.borrowPurchaseActivation,'function');
  const env=fixture();
  const lease=await module.borrowPurchaseActivation(env.browser,env.tabs[0]);
  assert.equal(env.tabs.find(tab=>tab.active).id,1);
  await lease.release();
  assert.equal(env.tabs.find(tab=>tab.active).id,2);
  assert.equal(env.listeners.size,0);
});

test('购买期间用户自行切换后不切回，也不重新夺回活动页', async () => {
  assert.equal(typeof module.borrowPurchaseActivation,'function');
  const env=fixture();
  const lease=await module.borrowPurchaseActivation(env.browser,env.tabs[0]);
  await env.browser.tabs.update(3,{active:true});
  await lease.release();
  assert.equal(env.tabs.find(tab=>tab.active).id,3);
  assert.equal(env.updates.length,2);
  assert.equal(env.listeners.size,0);
});

test('原活动页已移动或关闭时不改动其他窗口，目标变址不激活', async () => {
  assert.equal(typeof module.borrowPurchaseActivation,'function');
  const env=fixture();
  const lease=await module.borrowPurchaseActivation(env.browser,env.tabs[0]);
  env.tabs[1].windowId=8;
  await lease.release();
  assert.equal(env.updates.length,1);
  assert.equal(env.listeners.size,0);
  const next=fixture(), expected={...next.tabs[0]};
  next.tabs[0].url+='?changed';
  await assert.rejects(module.borrowPurchaseActivation(next.browser,expected),/改变/);
  assert.equal(next.updates.length,0);
});
