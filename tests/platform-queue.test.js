import test from 'node:test';
import assert from 'node:assert/strict';

// 实际执行异步工作，若移除平台串行器，同平台调用就会交错。
test('同平台串行、跨平台并行，失败不堵塞下一次请求', async () => {
  const mod = await import('../lib/platform-queue.js').catch(() => ({}));
  assert.equal(typeof mod.withPlatformLock, 'function');
  const events = []; // 验证共享 Cookie 所属的操作顺序。
  let release; // 手动网络闸门，避免时间相关测试。
  const gate = new Promise((resolve) => { release = resolve; });
  const a = mod.withPlatformLock('baidu', async () => { events.push('a'); await gate; events.push('b'); throw new Error('失败'); });
  const b = mod.withPlatformLock('baidu', async () => { events.push('c'); });
  await mod.withPlatformLock('quark', async () => { events.push('q'); });
  assert.deepEqual(events, ['a', 'q']);
  release();
  await assert.rejects(a, /失败/);
  await b;
  assert.deepEqual(events, ['a', 'q', 'b', 'c']);
});

test('只读查询超时释放平台队列，后续查询不被永久挂起', async () => {
  const mod = await import('../lib/platform-queue.js');
  const events = [];
  const first = mod.withPlatformLock('timeout-platform', async () => new Promise(() => {}), { timeoutMs: 15 });
  const second = mod.withPlatformLock('timeout-platform', async () => { events.push('second'); }, { timeoutMs: 100 });
  await assert.rejects(first, (error) => error.code === 'PLATFORM_TIMEOUT');
  await second;
  assert.deepEqual(events, ['second']);
});

test('读查询排在真实写入后超时也不能越过写入', async () => {
  const mod = await import('../lib/platform-queue.js');
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const write = mod.withPlatformLock('write-then-read', async () => { events.push('write-start'); await gate; events.push('write-end'); });
  const read = mod.withPlatformLock('write-then-read', async () => { events.push('read-start'); }, { kind: 'read', timeoutMs: 10 });
  let secondWriteStarted = false;
  const secondWrite = mod.withPlatformLock('write-then-read', async () => { secondWriteStarted = true; events.push('second-write'); });
  await assert.rejects(read, (error) => error.code === 'PLATFORM_TIMEOUT');
  assert.equal(secondWriteStarted, false);
  release();
  await write; await secondWrite;
  assert.deepEqual(events, ['write-start', 'write-end', 'second-write']);
});

test('挂起只读查询超时后允许后续只读查询继续', async () => {
  const mod = await import('../lib/platform-queue.js');
  const events = [];
  const first = mod.withPlatformLock('read-then-read', async () => new Promise(() => {}), { kind: 'read', timeoutMs: 10 });
  const second = mod.withPlatformLock('read-then-read', async () => { events.push('second-read'); }, { kind: 'read', timeoutMs: 100 });
  await assert.rejects(first, (error) => error.code === 'PLATFORM_TIMEOUT');
  await second;
  assert.deepEqual(events, ['second-read']);
});
