import test from 'node:test';
import assert from 'node:assert/strict';

// 请求和响应体读取都必须受同一个超时控制，避免一个网盘永久占住队列。
test('无响应请求会中止，且不自动重放 POST', async (t) => {
  const mod = await import('../lib/network-request.js').catch(() => ({}));
  assert.equal(typeof mod.fetchJson, 'function');
  let calls = 0; // 真正调用底层 fetch 的次数。
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    calls += 1;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('请求超时')), { once: true }));
  });
  await assert.rejects(mod.fetchJson('https://example.invalid', { method: 'POST' }, 5), /超时/);
  assert.equal(calls, 1);
});
