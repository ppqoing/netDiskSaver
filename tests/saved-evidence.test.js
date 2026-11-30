import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineSaveVerification } from '../batch/saved-evidence.js';

// 旧批次可能只剩“提交过”的标记；缺回执不是从未保存的证据。
test('离线筛选将纯待提交和历史提交未知分开，不要求每个空记录访问网盘', () => {
  const row = {mode:'cloud', platform:'baidu', status:'ready', chunks:[{status:'queued'}]};
  assert.equal(offlineSaveVerification(row).status,'not_submitted');
  assert.equal(offlineSaveVerification({...row,status:'pending_confirmation',chunks:[]}).status,'unconfirmed');
  assert.equal(offlineSaveVerification({...row,status:'needs_attention',cloudSubmissionUncertain:true}).status,'unconfirmed');
  assert.equal(offlineSaveVerification({...row,chunks:[{status:'queued',operationId:'旧请求'}]}).status,'unconfirmed');
});

test('同步回执只证明历史；PikPak 不轮询，百度、夸克仅把有可查询任务的资源留给网盘', () => {
  const row = {mode:'cloud', platform:'baidu', status:'cloud_saved'};
  const chunks = [{status:'confirmed',receipt:{syncEvidence:{version:1,count:1,targetPaths:['/目标/当时的文件']}}}];
  assert.match(offlineSaveVerification({...row,chunks}).message, /同步.*无法在线复查/);
  for (const platform of ['baidu','quark']) {
    assert.equal(offlineSaveVerification({...row,platform,chunks:[...chunks,{receipt:{taskId:'123'}}]}),null);
  }
  assert.equal(offlineSaveVerification({...row,platform:'pikpak',chunks:[{receipt:{taskId:'123'}}]}).status,'unsupported');
  assert.equal(offlineSaveVerification({...row,chunks:[{receipt:{taskId:'0'}}]}).status,'unconfirmed');
});
