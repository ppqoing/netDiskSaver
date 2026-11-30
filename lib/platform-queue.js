// 每个平台共享一个串行尾部；避免百度分享 Cookie 和其他平台登录状态互相覆盖。
const tails = new Map();

// 路由与批量调度器共同使用；适配器内部不能再次获取同一把锁。
// signal/timeoutMs 仅用于只读查询：排队或请求超时后释放本地队列，且不会再启动已取消的操作。
export function withPlatformLock(platform, operation, { signal, timeoutMs = 0, kind = 'write' } = {}) {
  const previousEntry = tails.get(platform);
  const previous = previousEntry?.promise || Promise.resolve(); // 上一次同平台操作。
  let timer, abortListener, expired = false;
  const guarded = previous.then(() => {
    if (signal?.aborted || expired) {
      const error = Object.assign(new Error('平台查询已取消'), { code: 'PLATFORM_ABORTED' });
      throw error;
    }
    return operation();
  });
  const timeout = timeoutMs > 0 ? new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      const error = Object.assign(new Error('平台队列操作超时'), { code: 'PLATFORM_TIMEOUT' });
      reject(error);
    }, timeoutMs);
  }) : null;
  const aborted = signal ? new Promise((_, reject) => {
    abortListener = () => {
      expired = true;
      reject(Object.assign(new Error('平台查询已取消'), { code: 'PLATFORM_ABORTED' }));
    };
    if (signal.aborted) abortListener();
    else signal.addEventListener('abort', abortListener, { once: true });
  }) : null;
  // 超时 race 只释放本地队列；迟到的 provider 结果仍会被 Promise 链吸收，不再影响批次。
  const result = (timeout || aborted) ? Promise.race([guarded, timeout, aborted].filter(Boolean)) : guarded;
  result.then(() => { clearTimeout(timer); if (abortListener) signal.removeEventListener('abort', abortListener); },
    () => { clearTimeout(timer); if (abortListener) signal.removeEventListener('abort', abortListener); });
  // 尾部同时等待前项和本次有界结果：读超时不会越过真实写入，挂起读超时后也能释放后续队列。
  const tail = Promise.allSettled([previous, result]).then(() => {});
  const entry = { promise: tail, kind };
  tails.set(platform, entry);
  tail.then(() => { if (tails.get(platform) === entry) tails.delete(platform); });
  return result;
}
