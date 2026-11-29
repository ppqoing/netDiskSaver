import test from 'node:test';
import assert from 'node:assert/strict';
import * as activity from '../batch/activity-log.js';

// 构造离线大批次，不使用真实链接、账户或远端请求。
function fixture() {
  const groups = Array.from({ length: 577 }, (_, i) => ({ id: `g${i}`, pageIds: [`p${i}`] }));
  const resources = groups.map((_, i) => ({ id: `r${i}`, sources: [{ pageId: `p${i}` }] }));
  const entries = Array.from({ length: 1000 }, (_, i) => ({ at: '2026-11-16T01:00:00Z', level: 'info', stage: '扫描', message: '已扫描', pageId: `p${i % 577}`, resourceId: `r${i % 577}` }));
  return { batch: { groups, resources }, entries };
}

test('整批日志保留 577 组 1000 条日志的定位和文本', () => {
  assert.equal(typeof activity.formatLogs, 'function');
  const { batch, entries } = fixture();
  const output = activity.formatLogs(entries, batch);
  assert.equal(output.length, 1000);
  for (let i = 0; i < output.length; i++) assert.ok(output[i].endsWith(`[信息] [扫描] 组 ${i % 577 + 1} / 链接 1 · 已扫描`));
});

test('整批定位保留重复来源的首组、链接序号和已删除来源', () => {
  assert.equal(typeof activity.formatLogs, 'function');
  const batch = { groups: [{ pageIds: ['a'] }, { pageIds: ['b'] }], resources: [
    { id: 'first', sources: [{ pageId: 'a' }] },
    { id: 'shared', sources: [{ pageId: 'b' }, { pageId: 'a' }, { pageId: 'a' }] }
  ] };
  const entry = { at: 0, level: 'warn', stage: '扫描', message: '[密码已隐藏] [链接]', resourceId: 'shared', pageId: 'b' };
  assert.ok(activity.formatLogs([entry], batch)[0].endsWith('组 1 / 链接 2 · [密码已隐藏] [链接]'));
  assert.ok(activity.formatLogs([{ ...entry, resourceId: 'gone', pageId: 'deleted-page' }], batch)[0].endsWith('来源 deleted- · [密码已隐藏] [链接]'));
  batch.groups.reverse();
  assert.ok(activity.formatLogs([entry], batch)[0].endsWith('组 1 / 链接 1 · [密码已隐藏] [链接]'));
});

test('577 组 1000 条日志的新旧输出一致并报告离线计时', (context) => {
  const { batch, entries } = fixture();
  // 旧单条 API 是对照路径；输出全等约束时间、等级、定位和脱敏后的日志文本。
  const oldRun = () => entries.map((entry) => activity.formatLog(entry, batch));
  const newRun = () => activity.formatLogs(entries, batch);
  assert.deepEqual(newRun(), oldRun());
  oldRun(); newRun(); // 预热，避免模块及区域时间初始化污染计时。
  const measure = (run) => {
    const samples = [];
    for (let i = 0; i < 7; i++) { const start = performance.now(); run(); samples.push(performance.now() - start); }
    return samples.sort((a, b) => a - b)[3];
  };
  const oldMs = measure(oldRun), newMs = measure(newRun);
  context.diagnostic(`577 groups/resources, 1000 logs, 7 次中位数：旧 ${oldMs.toFixed(2)} ms，新 ${newMs.toFixed(2)} ms，${(oldMs / newMs).toFixed(2)}x；含索引构建及时间格式化`);
});

test('整批格式化不会重新暴露已脱敏日志中的密码和凭据', () => {
  const batch = { groups: [{ pageIds: ['a'], archivePwd: 'archive-secret' }], resources: [{ id: 'r', pwd: 'share-secret', sources: [{ pageId: 'a' }] }] };
  activity.appendLog(batch, { stage: '扫描', message: 'archive-secret share-secret https://example.invalid/?token=secret Cookie: sensitive', resourceId: 'r', pageId: 'a' });
  const [text] = activity.formatLogs(batch.logs, batch);
  assert.ok(text.includes('[密码已隐藏]'));
  assert.ok(text.includes('[链接]'));
  assert.doesNotMatch(text, /archive-secret|share-secret|sensitive|example\.invalid/);
});

test('重复资源 ID 和日志网页优先匹配均保持旧定位语义', () => {
  const batch = { groups: [{ pageIds: ['a'] }, { pageIds: ['b'] }, { pageIds: ['c'] }], resources: [
    { id: 'duplicate', sources: [{ pageId: 'c' }] },
    { id: 'duplicate', sources: [{ pageId: 'a' }] },
    { id: 'other', sources: [{ pageId: 'b' }] }
  ] };
  const entry = { at: 0, level: 'info', stage: '保存', message: '完成', resourceId: 'duplicate', pageId: 'b' };
  // 第一条同 ID 资源属于组 3，但日志网页属于组 2；组 2 无此链接，因此编号为 0。
  assert.ok(activity.formatLogs([entry], batch)[0].endsWith('组 2 / 链接 0 · 完成'));
  assert.ok(activity.formatLogs([{ ...entry, pageId: 'a' }], batch)[0].endsWith('组 1 / 链接 1 · 完成'));
  assert.ok(activity.formatLogs([{ ...entry, pageId: '', resourceId: '' }], batch)[0].endsWith('[保存] 完成'));
  assert.deepEqual(activity.formatLogs([], batch), []);
});
