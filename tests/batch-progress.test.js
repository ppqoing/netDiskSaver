import test from 'node:test';
import assert from 'node:assert/strict';
import * as progress from '../batch/display.js';
import { groupSlices } from '../batch/group-list.js';

// 一轮仍有页面待扫时，先报告真实的扫描阶段，不能提前显示资源阶段已完成。
test('扫描进度按页计数，需处理和跳过都是已有结果，不把进行中算作完成', () => {
  const pages = ['loading', 'queued', 'done', 'needs_attention', 'skipped', 'failed'].map(status => ({status}));
  assert.equal(progress.progressStage({mode:'auto', pages}), 'scan');
  assert.deepEqual(progress.stageProgress('scan', pages, []),
    {stage:'scan', processed:4, total:6, active:1, attention:2, confirming:0});
  assert.equal(progress.progressStage({mode:'auto', pages:[{status:'done'}]}), 'auto');
});

test('购买进度只算有购买任务或结果的页，已授权待回执不算已购买', () => {
  const pages = [{status:'done'}, {status:'purchasing', purchase:{state:'submitted'}},
    {status:'needs_attention', purchaseRequired:true}, {status:'done',purchase:{state:'done'}},
    {status:'needs_attention',purchase:{state:'unknown'}}, {status:'needs_attention',scanIssue:'purchase_window_missing'}];
  assert.deepEqual(progress.stageProgress('purchase', pages, []),
    {stage:'purchase', processed:3, total:5, active:1, attention:2, confirming:0});
});

test('链接校验只认本轮结果，自动保存区分已记录、在处理、待网盘确认和需处理', () => {
  const rows = [
    {mode:'cloud',status:'ready',validation:{runId:'旧',status:'valid'}},
    {mode:'local',status:'local_saved',validation:{runId:'新',status:'unsupported'}},
    {mode:'cloud',status:'pending_confirmation',validation:{runId:'新',status:'valid'}},
    {mode:'cloud',status:'failed',validation:{runId:'新',status:'failed'}},
    {mode:'cloud',status:'saving',validation:{status:'checking'}},
    {mode:'skip',status:'skipped',validation:{runId:'新',status:'valid'}},
  ];
  assert.deepEqual(progress.stageProgress('validate', [], rows, '新'),
    {stage:'validate', processed:3, total:5, active:1, attention:2, confirming:0});
  assert.deepEqual(progress.stageProgress('auto', [], rows),
    {stage:'auto', processed:2, total:5, active:1, attention:1, confirming:1});
  assert.deepEqual(progress.stageProgress('scan', [], []),
    {stage:'scan', processed:0, total:0, active:0, attention:0, confirming:0});
});

test('并发组号与完整批次顺序相同，筛选不重排，共用链接只计入所属组', () => {
  const groups = ['a','b','c'].map(id => ({id, pageIds:[id]}));
  const pages = ['loading','done','loading'].map((status, i) => ({id:groups[i].id, status}));
  const shared = {id:'s', groupId:'b', sources:[{pageId:'a'},{pageId:'b'}], mode:'cloud', status:'saving'};
  const batch = {mode:'auto', groups, pages, resources:[shared]};
  const views = () => Array.from(groupSlices(batch), slice => slice.view);
  assert.deepEqual(views().filter(view => view.groupProgress.active).map(view => view.groupNumber), [1,3]);
  pages.forEach(page => { page.status = 'done'; });
  assert.deepEqual(views().map(view => [view.groupNumber,view.groupProgress.total,view.groupProgress.active]),
    [[1,0,0],[2,1,1],[3,0,0]]);
});

test('网盘保存核验是独立阶段：不把排队页、仅本地链接和上轮的结果算入当前进度', () => {
  const rows = [['cloud','新','confirmed'],['cloud','新','unconfirmed'],['cloud','新','checking'],
    ['cloud','旧','confirmed'],['local','新','confirmed'],['skip','新','confirmed']]
    .map(([mode,runId,status]) => ({mode,saveVerification:{runId,status,source:'destination'}}));
  assert.equal(progress.progressStage({mode:'verifySaved',pages:[{status:'queued'}]}), 'verifySaved');
  assert.deepEqual(progress.stageProgress('verifySaved', [], rows, '新'),
    {stage:'verifySaved', processed:2, total:4, active:1, attention:1, confirming:0});
});

test('目录核对汇总区分全部和部分找到、未找到、无法核对，不计进行中、本地和其他轮次', () => {
  const rows = ['confirmed','partial','checking','not_found','unconfirmed','unsupported']
    .map(status => ({mode:'cloud',saveVerification:{runId:'本轮',status,source:'destination'}}));
  rows.push({mode:'local',saveVerification:{runId:'本轮',status:'confirmed',source:'destination'}},
    {mode:'cloud',saveVerification:{runId:'旧',status:'confirmed',source:'destination'}});
  assert.deepEqual(progress.verificationCounts(rows, '本轮'), {confirmed:1, partial:1, unknown:2, notFound:1});
  assert.deepEqual(progress.stageProgress('verifySaved', [], rows, '本轮'),
    {stage:'verifySaved',processed:5,total:7,active:1,attention:4,confirming:0});
});

test('历史回执确认不计为在目标目录中找到', () => {
  const rows = [{mode:'cloud',saveVerification:{runId:'旧轮',status:'confirmed'}}];
  assert.deepEqual(progress.verificationCounts(rows, '旧轮'), {confirmed:0,partial:0,unknown:1,notFound:0});
  assert.equal(progress.stageProgress('verifySaved', [], rows, '旧轮').attention, 1);
});
