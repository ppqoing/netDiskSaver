import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../content/content.js', import.meta.url), 'utf8'); // 执行真实内容脚本，不复写提取消息处理器。

// 页面计时器始终不执行，模拟长期后台限速；扩展消息仍能驱动同步观察。
async function fixture() {
  let listener, now = 1000, reads = 0;
  const observers = new Set(); // 验证超时、取消或换令牌后没有残留 DOM 观察器。
  const extraction = { url:'https://example.test/thread-801-1-1.html', links:[{url:'https://pan.baidu.com/s/1ready',pwd:'abcd'}] };
  const context = {
    window: { addEventListener() {} }, location: { href:extraction.url, protocol:'https:' },
    crypto: { randomUUID: () => 'doc-1' }, Date: class extends Date { static now() { return now; } },
    document: { body:{}, readyState:'complete' },
    setTimeout() { return 1; }, clearTimeout() {},
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    NSPurchase: { async resume() {} },
    NSPageExtractor: { extractPage(options) { assert.equal(options.includeMagnets,true); reads++; return extraction; } },
    chrome: { runtime: { id:'ext', onMessage:{ addListener(value) { listener=value; } } },
      storage:{ local:{ get:()=>new Promise(()=>{}) }, onChanged:{addListener(){}} } },
  };
  context.window.top = context.window;
  await runInNewContext(source, context);
  return { context, observers, extraction, get reads() { return reads; },
    advance(ms) { now += ms; }, mutate() { for (const observer of observers) observer.callback(); },
    send(extra = {}) { let response; listener({type:'batch.extract',token:'read-1',waitForDom:true,...extra},{id:'ext'},value=>{response=value;}); return response; } };
}

test('正文稳定检测不依赖页面计时器，后台两次消息即可拿到结果', async () => {
  const env = await fixture();
  assert.equal(env.send()?.pending, true);
  assert.equal(env.reads, 0);
  env.advance(201);
  const reply = env.send();
  assert.equal(reply?.ok, true);
  assert.equal(reply.instanceId, 'doc-1');
  assert.deepEqual(reply.extraction, env.extraction);
  assert.equal(env.observers.size, 0);
});

test('正文一直变化仍在两秒上限提取，且取消消息只清理对应令牌', async () => {
  const env = await fixture();
  assert.equal(env.send()?.pending, true);
  env.advance(1900); env.mutate();
  assert.equal(env.send()?.pending, true);
  env.advance(101);
  assert.equal(env.send()?.ok, true);
  assert.equal(env.reads, 1);
  env.send({ token:'read-2' });
  env.send({type:'batch.extractCancel'});
  assert.equal(env.observers.size, 1);
  env.send({type:'batch.extractCancel',token:'read-2'});
  assert.equal(env.observers.size, 0);
});

test('提取异常通过消息明确回报，不留成无限等待', async () => {
  const env = await fixture();
  env.context.NSPageExtractor.extractPage = () => { throw new Error('正文读取失败'); };
  env.send(); env.advance(201);
  const reply = env.send();
  assert.equal(reply?.ok, false);
  assert.match(reply.message, /正文读取失败/);
  assert.equal(env.observers.size, 0);
});

test('两个批次读取同一页时稳定期互不重置，取消也不串任务', async () => {
  const env = await fixture();
  env.send({token:'one'}); env.advance(100); env.send({token:'two'});
  env.advance(101);
  assert.equal(env.send({token:'one'})?.extraction, env.extraction);
  assert.equal(env.send({token:'one',waitForDom:false})?.extraction, env.extraction);
  assert.equal(env.observers.size, 1);
  env.advance(100);
  assert.equal(env.send({token:'two'})?.extraction, env.extraction);
  assert.equal(env.observers.size, 0);
});
