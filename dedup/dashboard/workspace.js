/** 将原去重协议包进工作台专用通道，保留勾选和分页参数。 */
export function envelope({ type, ...parameters }) {
  return { ...parameters, type: 'dedup.command', command: type };
}

/** 对话框独占一次性票据；先取走再提交，即使失败也不能重复使用。 */
export function createConfirmation() {
  let pending = null;
  return {
    remember(scanId, preview) {
      pending = scanId && preview.selectedCount > 0 && preview.confirmationId
        ? { scanId, confirmationId: preview.confirmationId } : null;
      return Boolean(pending);
    },
    take(scanId) {
      const ticket = pending;
      pending = null;
      return ticket?.scanId === scanId && ticket ? ticket : null;
    },
  };
}
