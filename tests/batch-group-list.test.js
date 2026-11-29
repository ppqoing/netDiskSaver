import test from 'node:test';
import assert from 'node:assert/strict';

test('按网页分配共享链接，保留隐藏拥有者的锁和目录，同一组的两个来源不重复显示', async () => {
  const { groupSlices } = await import('../batch/group-list.js');
  const groups = [{id:'a', pageIds:['p1','p2'], dirPath:'/甲'}, {id:'b', pageIds:['p3'], dirPath:'/乙'}];
  const resources = [{id:'r1', groupId:'a', sources:['p1','p2','p3'].map(pageId => ({pageId}))},
    {id:'r2', groupId:'b', sources:[{pageId:'p3'}]}];
  const batch = {id:'batch', groups, pages:['p1','p2','p3'].map(id => ({id})), resources, settings:{}};
  const [a,b] = groupSlices(batch);
  assert.deepEqual([a.rows.map(x=>x.id), b.rows.map(x=>x.id)], [['r1'],['r1','r2']]);
  assert.deepEqual(b.view.resources.map(x=>x.id), ['r2']);
  assert.deepEqual(b.view.pages.map(x=>x.id), ['p3']);
  assert.equal(b.view.groups.find(g=>g.id==='a').dirPath, '/甲');
});
