// 工作台和原网页使用同一套进度与大小文案，未知大小不得当作 0。
export const labels = { draft: '待开始', running: '处理中', waiting: '等待确认/退避', completed: '本轮处理结束', paused: '已暂停', pausing: '正在暂停', stopping: '正在停止', stopped: '已停止',
  queued: '待加载', loading: '提取中', done: '已扫描', skipped: '已跳过', pending_validation: '待校验', validating: '校验中', ready: '就绪', saving: '保存中',
  pending_confirmation: '待远端确认', cloud_saved: '云端已确认', local_saved: '本地已入库', failed: '失败', needs_attention: '需人工处理',
  none: '未写文件', pending: '待追加', writing: '文件写入中', written: '已追加文件', unknown: '追加结果待核对', needs_permission: '文件待选择/授权' };

// 用整数换算，保留部分清单的“至少”以及尚未统计的条目数。
export function sizeText(size) {
  if (!size || size.status === 'unknown') return '未知大小';
  const bytes = BigInt(size.bytes || '0'), units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let divisor = 1n, index = 0;
  while (bytes >= divisor * 1024n && index < units.length - 1) { divisor *= 1024n; index++; }
  const formatted = Number(bytes * 100n / divisor) / 100;
  return (size.status === 'partial' ? '至少 ' : '') + formatted + ' ' + units[index] + (size.unknownCount ? ` + ${size.unknownCount} 项未知` : '');
}

// 各阶段的分母不同：扫描、购买按页；校验、保存只统计该模式涉及的去重链接。
const stageNames = {scan:'扫描', purchase:'购买', validate:'链接校验', auto:'自动保存', groupSave:'本组转存', verifySaved:'网盘保存核验'};
export const saveVerificationLabels = {queued:'待核验', checking:'核验中', confirmed:'目录内已找到', unconfirmed:'无法核对', partial:'部分找到', not_found:'未找到',
  unsupported:'无法在线核验', failed:'核验未通过', not_submitted:'无转存记录'};

// 核验已有保存结果不需要打开任何网页；其他模式先完成排队中的页面扫描。
export function progressStage(batch) {
  if (batch.mode === 'verifySaved' || batch.mode === 'groupSave') return batch.mode;
  return batch.pages?.some(page => ['queued','loading'].includes(page.status)) ? 'scan' : Object.hasOwn(stageNames, batch.mode) ? batch.mode : 'scan';
}

// 返回本轮只读检查标识，避免再次校验时沿用上一轮的计数。
export function progressRun(batch, stage) {
  if (stage === 'groupSave') return new Set(batch.groupSave?.ids || []); // 顶部和组卡使用固定的同一轮范围。
  return stage === 'verifySaved' ? batch.verificationRun : stage === 'validate' ? batch.validationRun : undefined;
}

// 已处理表示已有结论，不等同于成功。等待回执、进行中和需人工核对分别计数。
export function stageProgress(stage, pages, rows, runId) {
  const result = {stage, processed:0, total:0, active:0, attention:0, confirming:0};
  const add = state => {
    result.total++;
    if (state === 'done' || state === 'attention') result.processed++;
    if (state === 'active' || state === 'attention' || state === 'confirming') result[state]++;
  };
  if (stage === 'scan' || stage === 'purchase') {
    for (const page of pages) {
      if (stage === 'scan') {
        const state = page.status;
        add(['done','skipped'].includes(state) ? 'done' : ['failed','needs_attention'].includes(state) ? 'attention' : state === 'loading' ? 'active' : '');
      } else {
        const state = page.purchase?.state, issue = page.scanIssue?.startsWith('purchase_');
        if (!state && !issue && !page.purchaseRequired) continue;
        add(issue || ['failed','unknown'].includes(state) ? 'attention' : ['done','duplicate'].includes(state) ? 'done'
          : page.status === 'purchasing' || ['preparing','submitted'].includes(state) ? 'active' : '');
      }
    }
  } else for (const row of rows) {
    if (stage === 'groupSave' && (!runId?.has(row.id) || row.mode !== 'cloud')) continue;
    if (row.mode === 'skip' || stage === 'verifySaved' && row.mode !== 'cloud') continue;
    if (stage === 'auto' || stage === 'groupSave') {
      const state = row.status;
      add(['cloud_saved','local_saved'].includes(state) ? 'done' : ['failed','needs_attention'].includes(state) ? 'attention'
        : ['saving','validating'].includes(state) ? 'active' : state === 'pending_confirmation' ? 'confirming' : '');
    } else {
      const check = stage === 'verifySaved' ? row.saveVerification : row.validation;
      const inRun = runId && check?.runId === runId;
      const checking = check?.status === 'checking' && (inRun || stage === 'validate' && !check.runId);
      add(checking ? 'active' : !inRun || check.status === 'queued' ? ''
        : (stage === 'verifySaved' ? check.source === 'destination' && check.status === 'confirmed' : check.status === 'valid') ? 'done' : 'attention');
    }
  }
  return result;
}

// 组卡、浮窗与顶部共用单位及文案；零项显示 0/0，不制造完成百分比。
export function progressText(value) {
  const unit = ['scan','purchase'].includes(value.stage) ? '页' : '条';
  return stageNames[value.stage] + ' ' + value.processed + '/' + value.total + ' ' + unit;
}

// 只汇总当前核验轮次的云端链接；部分或无法核对的证据不能合并到“已确认”。
export function verificationCounts(rows, runId) {
  const counts = {confirmed:0, partial:0, unknown:0, notFound:0};
  for (const row of rows) {
    const check = row.saveVerification;
    if (row.mode !== 'cloud' || !runId || check?.runId !== runId || ['queued','checking'].includes(check.status)) continue;
    if (check.source !== 'destination') counts.unknown++;
    else if (check.status === 'confirmed' || check.status === 'partial') counts[check.status]++;
    else if (check.status === 'not_found') counts.notFound++;
    else counts.unknown++;
  }
  return counts;
}
