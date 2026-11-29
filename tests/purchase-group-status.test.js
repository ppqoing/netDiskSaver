import test from 'node:test';
import assert from 'node:assert/strict';
import { groupPurchaseResults } from '../batch/group-view.js';

// 状态矩阵防止成功来源覆盖未决结果，或把单纯等待误标成异常。
test('购买状态由各来源持久记录独立派生', () => {
  const pages = ['done', 'failed', 'unknown', 'submitted', 'preparing', 'duplicate'].map((state, index) => ({ id: String(index), purchase: { state, message: '后台原因' } }));
  pages.push({ id: 'waiting', purchaseRequired: true }, { id: 'notSent', scanIssue: 'purchase_not_sent', error: '缺少按钮' }, { id: 'other', purchase: { state: 'failed' } });
  const results = groupPurchaseResults({ pages }, { pageIds: pages.slice(0, -1).map(page => page.id) });
  assert.deepEqual(results.map(result => result.warning), [false, true, true, false, false, false, false, true]);
  assert.equal(results.length, 8);
  assert.match(results[0].text, /无需购买|已提取/);
  assert.equal(results[1].reason, '后台原因');
  assert.equal(results[7].reason, '缺少按钮');
});

// 已确认解锁却提取失败不能伪装为全部完成，也不能丢掉提取错误。
test('购买完成后提取待处理仍明确标黄', () => {
  const [result] = groupPurchaseResults({ pages: [{ id: 'one', purchase: { state: 'done', message: '购买已确认' }, scanIssue: 'purchase_extract_failed', error: '链接解析失败' }] }, { pageIds: ['one'] });
  assert.equal(result.warning, true);
  assert.match(result.text, /已解锁.*提取待处理/);
  assert.equal(result.reason, '链接解析失败');
});

test('旧批次已记解锁时，不再把上一轮购买超时当成提取失败原因', () => {
  const page = { id: '旧原帖', purchase: { state: 'done' }, scanIssue: 'purchase_extract_failed',
    error: '购买结果待确认，请核对原帖及购买记录；不会再次提交' };
  const [result] = groupPurchaseResults({pages:[page]}, {pageIds:[page.id]});
  assert.equal(result.warning, true); assert.match(result.reason, /重新扫描此页/);
  assert.doesNotMatch(result.reason, /购买结果待确认/);
});

test('购前扫描失败标黄，不把已确认无需购买的网页写成暂无结果', () => {
  const pages = [{id:'unlocked', status:'done', purchaseRequired:false},
    {id:'unread', status:'needs_attention', scanIssue:'tab_missing', error:'原标签不存在'}];
  const [ready, missing] = groupPurchaseResults({pages}, {pageIds:['unlocked','unread']});
  assert.equal(ready.warning, false); assert.match(ready.text, /无需购买/);
  assert.equal(missing.warning, true); assert.match(missing.text, /扫描/); assert.equal(missing.reason, '原标签不存在');
});
