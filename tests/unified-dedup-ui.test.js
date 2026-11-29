import test from 'node:test';
import assert from 'node:assert/strict';
import { createDashboardModel } from '../dedup/dashboard/dashboard-model.js';

test('扫描和清除登录绑定当时看到的账号，过期响应不能写入新视图', async () => {
  let finish;
  const sent = [];
  const model = createDashboardModel(async message => {
    sent.push(message);
    if (message.type === 'GET_STATE') return {ok:true, authenticated:true, accountView:'view-a'};
    if (message.type === 'START_SCAN') return new Promise(resolve => { finish = resolve; });
    return {ok:true};
  });
  await model.refreshState();
  const pending = model.startScan();
  assert.deepEqual(sent.at(-1), {type:'START_SCAN', accountView:'view-a'});
  model.invalidateAccount();
  finish({ok:true, scanId:'old-scan', jobId:'old-job'});
  await assert.rejects(pending);
  assert.equal(model.getState().activeScanId, null);
  await model.refreshState();
  await model.clearAuth();
  assert.deepEqual(sent.at(-1), {type:'CLEAR_AUTH', accountView:'view-a'});
});

test('去重工作区单次只发送一个命名空间命令并保留业务参数', async () => {
  const { envelope } = await import('../dedup/dashboard/workspace.js');
  assert.deepEqual(envelope({type:'SET_FILE_SELECTION', selected:false, fileId:'example'}), {
    type:'dedup.command', command:'SET_FILE_SELECTION', selected:false, fileId:'example',
  });
});

test('回收票据绑定预览的扫描且只能使用一次', async () => {
  const { createConfirmation } = await import('../dedup/dashboard/workspace.js');
  const ticket = createConfirmation();
  assert.equal(ticket.take('scan'), null);
  ticket.remember('scan', { selectedCount: 1, confirmationId: 'once' });
  assert.equal(ticket.take('other'), null);
  assert.equal(ticket.take('scan'), null);
  ticket.remember('scan', { selectedCount: 1, confirmationId: 'second' });
  assert.deepEqual(ticket.take('scan'), { scanId: 'scan', confirmationId: 'second' });
  assert.equal(ticket.take('scan'), null);
});
