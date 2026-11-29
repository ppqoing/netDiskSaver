import {pikpakId} from '../lib/pikpak-location.js';
// 百度、夸克凭任务号复查；PikPak 凭本次官网返回的实际文件和父目录复查。
export function canQuerySaveReceipt(platform, receipt) {
  if(platform==='pikpak')return receipt?.platform==='pikpak'&&receipt.destination?.mode==='pikpak-default'&&
    /^[a-f0-9]{64}$/.test(receipt.inspectionKey||'')&&receipt.expectedIds?.length===1&&pikpakId(receipt.destination.fileId)&&pikpakId(receipt.destination.parentId);
  const id = receipt?.taskId;
  return ['baidu','quark'].includes(platform) && ['string','number'].includes(typeof id) && !!String(id).trim() && String(id).trim() !== '0';
}

// 后台唤醒和队列共用同一条件，浏览器中途回收后台时不会漏掉尚未核验的链接。
export function pendingSaveVerification(row, runId) {
  return row.mode === 'cloud' && (row.saveVerification?.runId !== runId || ['queued','checking'].includes(row.saveVerification?.status));
}

// 一次预判无需联网的链接；返回 null 才进入云端查询队列，数百个未提交的链接也不必逐条等。
export function offlineSaveVerification(row) {
  if (row.mode !== 'cloud') return null;
  const chunks = row.chunks || [];
  const submitted = row.cloudSubmissionUncertain || ['cloud_saved','pending_confirmation','saving'].includes(row.status) ||
    chunks.some(chunk => chunk.operationId || chunk.receipt || ['pending','saving','confirmed'].includes(chunk.status));
  if (!submitted) return {status:'not_submitted', message:'无转存记录：没有已提交的保存请求。'};
  if(row.platform==='pikpak'&&chunks.some(chunk=>canQuerySaveReceipt('pikpak',chunk.receipt)))return null;
  if (!['baidu','quark'].includes(row.platform))
    return {status:'unsupported', message:'此平台没有可验证的完成回执，请打开网盘核对目标目录。'};
  if (chunks.some(chunk => canQuerySaveReceipt(row.platform, chunk.receipt))) return null;
  const syncCount = chunks.filter(chunk => {
    const proof = chunk.receipt?.syncEvidence; // 仅识别新版适配器保存的同步回执，绝不作为本次在线成功。
    return row.platform === 'baidu' && proof?.version === 1 && proof.count > 0 && proof.targetPaths?.length === proof.count;
  }).length;
  return {status:'unconfirmed', message:syncCount
    ? '百度曾为 ' + syncCount + ' 段返回同步保存清单；没有可查询的任务号，本次无法在线复查。'
    : '有提交痕迹，但没有可查询的任务回执；请核对网盘目标目录，不会重新提交。'};
}
