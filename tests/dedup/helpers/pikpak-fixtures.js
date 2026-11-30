// 为看门狗测试模拟可恢复的远端错误。

export function apiError(status, { retryAfterMs, kind = 'api', reason = `http-${status}` } = {}) {
  return { status, retryAfterMs, kind, reason };
}
