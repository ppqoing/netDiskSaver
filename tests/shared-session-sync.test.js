import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('官方网页会话一度不可辨认后，同一快照恢复时必须再次通知后台', async () => {
  const source = await readFile(new URL('../content/token-sync.js', import.meta.url), 'utf8');
  const sent = []; let valid = true, poll; // 仅模拟页面会话采样和扩展消息，运行实际轮询逻辑。
  const snapshot = { platform: 'pikpak', sessionId: 'account', accessToken: 'sample' };
  vm.runInNewContext(source, { location: { hostname: 'mypikpak.com' }, localStorage: { length: 0 }, NSAuthSession: { selectSnapshot: () => valid ? { ok: true, snapshot } : { ok: false, reason: 'missing_snapshot' } },
    chrome: { runtime: { async sendMessage(m) { sent.push(m.type); return { ok: true }; } } }, setInterval(fn) { poll = fn; } });
  await new Promise(done => setImmediate(done)); valid = false; await poll(); valid = true; await poll();
  assert.deepEqual(sent, ['tokenSync', 'tokenSyncIssue', 'tokenSync']);
});
