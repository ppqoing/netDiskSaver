import test from 'node:test';
import assert from 'node:assert/strict';

test('网页组重扫目标按实际标签显式选择，不默认吞掉同组第二来源', async () => {
  const { sourcePages, pageChoiceLabel } = await import('../batch/group-list.js');
  const batch = {
    pages: [
      { id: 'page-a', tabId: 11, title: '同一帖子 · 标签 A', url: 'https://forum.test/topic?a=1' },
      { id: 'page-b', tabId: 22, title: '同一帖子 · 标签 B', url: 'https://forum.test/topic?a=1' },
    ],
  };
  const group = { id: 'group', pageIds: ['page-a', 'page-b'] };

  assert.deepEqual(sourcePages(batch, group).map(page => page.id), ['page-a', 'page-b']);
  assert.match(pageChoiceLabel(batch.pages[1], 1), /标签 B/);
  assert.match(pageChoiceLabel(batch.pages[1], 1), /22/);
});

test('指定页面重扫状态区分扫描中、完成结果和错误', async () => {
  const { pageScanStatus } = await import('../batch/group-list.js');

  assert.deepEqual(pageScanStatus({ status: 'loading' }), { kind: 'scanning', text: '正在扫描此页…' });
  assert.deepEqual(pageScanStatus({ status: 'done' }), { kind: 'result', text: '此页扫描完成' });
  assert.deepEqual(pageScanStatus({ status: 'failed', error: '读取超时' }), { kind: 'error', text: '扫描失败：读取超时' });
});

test('页面重扫状态键包含批次和页面身份，切换历史批次不会串显旧结果', async () => {
  const { pageScanKey } = await import('../batch/group-list.js');

  assert.equal(pageScanKey('batch-a', 'page-1'), 'batch-a:page-1');
  assert.notEqual(pageScanKey('batch-a', 'page-1'), pageScanKey('batch-b', 'page-1'));
});
