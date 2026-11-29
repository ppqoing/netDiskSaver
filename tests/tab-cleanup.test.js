import test from 'node:test';
import assert from 'node:assert/strict';
import { scanDuplicateTabs, closeDuplicateTabs } from '../workbench/tab-cleanup.js';

// 模拟同一窗口里的休眠、固定、活动和手动跳转；所有删除都留下编号供断言。
function fixture() {
  const url = 'https://example.test/post?q=1#part';
  const tabs = new Map(), removed = [];
  const put = (id, extra = {}) => tabs.set(id, { id, index: id, windowId: 1, title: '相同标题', url, ...extra });
  const api = { windows: { get: async id => ({ id, type: 'normal', incognito: id === 3 }) }, tabs: {
    query: async ({ windowId }) => [...tabs.values()].filter(t => t.windowId === windowId),
    get: async id => { if (!tabs.has(id)) throw Error('标签已关闭'); return tabs.get(id); },
    remove: async id => { removed.push(id); tabs.delete(id); },
  } };
  return { url, tabs, removed, put, api, context: { incognito: false, isTemporary: id => id === 99 } };
}

test('手动扫描仅按所选窗口完整网址分组：同标题、不同参数/锚点、内部页及任务临时页不参与', async () => {
  const { url, put, api, context } = fixture();
  put(1); put(2, { active: true }); put(3, { pinned: true }); put(4, { discarded: true });
  put(5, { url: url + 'x' }); put(6, { url: url.replace('q=1','q=2') }); put(7, { windowId: 2 }); put(99);
  put(10, { url: 'edge://settings/' }); put(11, { url: 'edge://settings/' });
  const groups = await scanDuplicateTabs(api, 1, context);
  assert.deepEqual(groups.map(g => g.url), [url]); assert.equal(groups[0].keeperId, 2);
  assert.deepEqual(groups[0].tabs.filter(t => t.canClose).map(t => t.id), [1,4]);
  await assert.rejects(scanDuplicateTabs(api, 3, context), /隐私|窗口/);
});

test('批量关闭只处理所选重项；页面跳转、跨窗口、受保护以及唯一保留页均不能关闭', async () => {
  const { url, tabs, removed, put, api, context } = fixture();
  for (let id = 1; id <= 7; id++) put(id);
  const [group] = await scanDuplicateTabs(api, 1, context);
  tabs.get(3).url += 'moved'; tabs.get(4).pinned = true; tabs.get(5).windowId = 2; tabs.get(6).active = true;
  const picks = [2,3,4,5,6,1,2].map(id => ({ id, keeperId: group.keeperId, url }));
  const result = await closeDuplicateTabs(api, 1, picks, context);
  assert.deepEqual(removed, [2]); assert.equal(result.closed, 1); assert.equal(result.skipped, 5);
  tabs.delete(1);
  assert.equal((await closeDuplicateTabs(api, 1, [{ id: 7, keeperId: 1, url }], context)).closed, 0);
  assert.ok(tabs.has(7));
});
