import { CLOUD_PLATFORMS, hasSubmitted, lockTargetPath, targetPath } from './model.js';
import { groupResources } from './resource-groups.js';
import { normalizeFileWrites } from './file-records.js';

// 正在执行或等待的批次已有调度者，不能并行发出新的转存。
const manualBusy = batch => ['running','waiting','pausing','stopping','scanning'].includes(batch.status);

// 授权绑定实际链接、目标和提交代次，而不是随日志、只读校验一起变化的整批版本。
function choiceFor(batch, row) {
  const path = targetPath(batch,row), submitted = hasSubmitted(row) || ['cloud_saved','pending_confirmation','saving'].includes(row.status);
  const passwords = row.passwordCandidates?.length > 1 ? row.passwordCandidates : [];
  const token = JSON.stringify([row.id,row.url,row.pwd,row.mode,path,passwords,row.manualAttemptId,row.lastCloudWrite,
    row.status === 'cloud_saved',submitted,(row.chunks || []).filter(c => c.operationId || c.receipt || c.status === 'confirmed').map(c => [c.id,c.operationId,c.status === 'confirmed'])]);
  return {id:row.id,token,path,url:row.url,name:row.resourceName || row.name,mode:row.mode,status:row.status,
    verification:row.saveVerification?.status,passwords,confirm:submitted || row.mode !== 'cloud' || !!passwords.length};
}

// 只展示该网页关联、且真正具备转存适配器的分享；不随当前列表筛选漏掉链接。
export function manualChoices(batch, groupId, writing = () => false) {
  if (!batch?.groups.some(g => g.id === groupId)) throw new Error('网页组不存在，请刷新');
  const occupied = new Set((batch.manualSaveQueue || []).flatMap(job => job.items.map(item => item.id)));
  const activeScope = new Set(manualBusy(batch) && batch.mode === 'groupSave' ? batch.groupSave?.ids : []);
  return groupResources(batch,groupId).filter(r => CLOUD_PLATFORMS.has(r.platform)).map(row => ({...choiceFor(batch,row),
    active:occupied.has(row.id) || row.status === 'saving' && writing(row.id) ||
      activeScope.has(row.id) && ['pending_validation','validating','ready','saving'].includes(row.status)}));
}

// 将一次人工点击原子登记到队列：共享行、重复消息、当前正在发出的写入不会产生第二笔。
export function enqueueManualSave(batch, request, writing) {
  const {groupId,requestId,selected,confirmed} = request, group = batch.groups.find(g => g.id === groupId);
  if (!group || typeof requestId !== 'string' || !requestId.length || requestId.length > 100 || !Array.isArray(selected) || !selected.length) throw new Error('请选择本组需要保存的链接');
  const queue = batch.manualSaveQueue ||= [];
  if (group.manualSave?.id === requestId || queue.some(job => job.id === requestId)) return group.manualSave?.message || '已收到这次保存请求';
  const choices = new Map(manualChoices(batch,groupId,writing).map(c => [c.id,c]));
  const occupied = new Set(); // 同一次点击的重复选择也仅保留一条。
  const items = [];
  for (const item of selected) {
    const choice = choices.get(item?.id);
    if (!choice) throw new Error('所选链接不属于本组或不支持网盘转存');
    if (occupied.has(item.id) || choice.active) continue;
    if (item.token !== choice.token) throw new Error('链接、目录或保存状态已变化，请重新点击保存到网盘');
    if (choice.confirm && confirmed !== true) throw new Error('请先确认手动保存所选链接，已有文件可能产生副本');
    if (choice.passwords.length && !choice.passwords.includes(item.password)) throw new Error('请选择已核对的提取码');
    items.push({id:item.id,token:choice.token,...(choice.passwords.length && {password:item.password})}); occupied.add(item.id);
  }
  if (!items.length) return '这些链接已在队列中或正在保存，不会重复提交。';
  const message = '已加入手动保存队列：' + items.length + ' 条；当前操作结束后依次转存。';
  queue.push({id:requestId,groupId,items}); group.manualSave = {id:requestId,message}; return message;
}

// 仅显式授权的旧回执可以让位给一次新转存；保留最近一次旧证据和本地文件回执。
function prepareManualRow(batch, row, requestId, password) {
  const path = lockTargetPath(batch,row);
  if (row.cloudSubmissionUncertain || ['cloud_saved','pending_confirmation','saving'].includes(row.status) ||
      row.chunks?.some(c => c.operationId || c.receipt || c.status === 'confirmed')) {
    row.previousCloudSave = {status:row.status,dirPath:path,chunks:row.chunks || [],destination:row.destination,
      saveVerification:row.saveVerification,uncertain:!!row.cloudSubmissionUncertain,submitted:true};
  }
  if (row.mode === 'local') { normalizeFileWrites(row); row.alsoWriteThirdParty = true; } // 切换前按旧方式识别双文件回执。
  if (password !== undefined) { row.pwd = password; row.passwordCandidates = [password]; }
  Object.assign(row,{manualAttemptId:requestId,dirPath:path,mode:'cloud',status:'pending_validation',chunks:[],
    cloudSubmissionUncertain:false,retrySafe:false,readAttempts:0,confirmAttempts:0,nextCheckAt:0,error:''});
  for (const key of ['inspectionKey','expectedEntries','destination','saveVerification']) delete row[key];
  row.version++;
}

// 在上一笔实际操作结束后优先响应人工请求，不让几百个页面或旧云端回执的等待阻塞人工保存。
export function canRunManualNow(batch) {
  if (!batch.manualSaveQueue?.length || batch.fileLease?.bulkLocal || ['pausing','stopping'].includes(batch.status)) return false;
  if (!['running','waiting'].includes(batch.status) || batch.mode !== 'groupSave' || !batch.groupSave?.manualId) return true;
  // 上一轮手动保存只有本组旧回执还在等待时，可用使用者刚核对的请求接替它。
  const next = batch.manualSaveQueue[0], scope = batch.groupSave;
  if (batch.status !== 'waiting' || scope.groupId !== next.groupId) return false;
  const ids = new Set(scope.ids), selected = new Set(next.items.map(item => item.id));
  const unfinished = batch.resources.filter(r => ids.has(r.id) && ['pending_validation','ready','validating','saving','pending_confirmation'].includes(r.status));
  return unfinished.length > 0 && unfinished.every(r => r.status === 'pending_confirmation' && selected.has(r.id));
}

// 再次按实际来源和授权快照核对。排队期间如已被别的操作保存或改了目录，不能代用户再提交。
export function activateManualSave(batch) {
  const job = batch.manualSaveQueue?.[0];
  if (!canRunManualNow(batch)) return;
  const group = batch.groups.find(g => g.id === job.groupId);
  const rows = new Map(groupResources(batch,job.groupId).map(r => [r.id,r]));
  if (job.items.some(item => rows.get(item.id)?.fileStatus === 'writing')) return;
  batch.manualSaveQueue.shift();
  if (!group) return;
  const ids = [];
  for (const item of job.items) {
    const row = rows.get(item.id);
    if (!row || choiceFor(batch,row).token !== item.token) continue;
    prepareManualRow(batch,row,job.id,item.password); ids.push(row.id);
  }
  const skipped = job.items.length - ids.length;
  const note = skipped ? '；' + skipped + ' 条链接或保存状态已变化，未重复提交，请重新核对' : '';
  group.manualSave = {id:job.id,message:ids.length ? '手动保存中：' + ids.length + ' 条' + note : '未发起转存' + note};
  if (ids.length) {
    const returnTo = ['running','waiting'].includes(batch.status) ? (batch.mode === 'groupSave' && batch.groupSave?.manualId
      ? batch.groupSave.returnTo : {mode:batch.mode,scope:batch.groupSave}) : null; // 恢复先前用户已启动的任务，不启动空闲批次。
    batch.mode = 'groupSave'; batch.status = 'running'; batch.groupSave = {groupId:group.id,ids,manualId:job.id,note,returnTo};
  }
}

// 将终态显示在对应组上；不能把一次请求已受理当成已在网盘找到文件。
export function finishManualSave(batch) {
  const scope = batch.groupSave, group = batch.groups.find(g => g.id === scope?.groupId);
  if (!scope?.manualId) return;
  const ids = new Set(scope.ids), done = batch.resources.filter(r => ids.has(r.id) && r.status === 'cloud_saved').length;
  if (group?.manualSave?.id === scope.manualId) group.manualSave.message = '手动保存结束：已确认 ' + done + '/' + ids.size + ' 条' +
    (done < ids.size ? '，其余请查看链接旁的结果' : '') + (scope.note || '') + '。';
  if (scope.returnTo) {
    batch.mode=scope.returnTo.mode; batch.status='running';
    if (scope.returnTo.scope) batch.groupSave=scope.returnTo.scope; else delete batch.groupSave;
  }
}

// 用户显式停止或浏览器完整重启时，尚未执行的点击不再自动发起转存。
export function cancelManualQueue(batch) {
  for (const job of batch.manualSaveQueue || []) {
    const group = batch.groups.find(g => g.id === job.groupId);
    if (group?.manualSave?.id === job.id) group.manualSave.message = '排队的手动保存已取消；需要时可再次点击保存到网盘。';
  }
  if (batch.manualSaveQueue?.length) batch.manualSaveQueue = [];
}
