import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 页面有自身输入焦点、可提取内容和子框架；仅用户显式操作才应提取。
const html = '<!doctype html><input id="editor"><script>document.querySelector("#editor").focus()</script><article>https://mypikpak.com/s/demo</article><iframe src="/child"></iframe>';
for (const edge of [false, true]) {
  test((edge ? 'Edge' : 'Chrome') + ' 生效域名的图标保留网页焦点、快捷键显式展开', async t => {
    const env = await launchFixture(t, { edge, panelDomains: ['127.0.0.1'], handleRequest(request, response) {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(request.url === '/child' ? '<p>子页</p>' : html);
    } });
    const page = await env.browser.newPage();
    for (const route of ['/', '/next', '/next']) {
      await page.goto(env.baseUrl + route);
      await page.waitForSelector('#netdisk-saver-host');
      const state = await page.evaluate(() => {
        const hosts = document.querySelectorAll('#netdisk-saver-host');
        const panel = hosts[0].shadowRoot;
        return [hosts.length, panel.querySelector('#ns-save').getBoundingClientRect().width > 0,
          document.activeElement.id, panel.querySelector('.ns-link-input').value,
          document.querySelector('iframe').contentDocument.querySelectorAll('#netdisk-saver-host').length];
      });
      assert.deepEqual(state, [1, false, 'editor', '', 0]);
      for (let i = 0; i < 2; i++) {
        await page.keyboard.down('Alt'); await page.keyboard.press('q'); await page.keyboard.up('Alt');
        assert.ok(await page.evaluate(() => document.querySelector('#netdisk-saver-host').shadowRoot.activeElement?.matches('.ns-link-input')));
      }
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'editor');
      assert.equal(await page.evaluate(() => document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-save').offsetWidth), 0);
    }
  });
}

// 建立真实站点私有文件，用 CDP 仅替换网盘和用户授权边界。
async function recordFixture(t) {
  const env = await launchFixture(t, { panelDomains: ['127.0.0.1'] });
  const page = await env.browser.newPage();
  const client = await page.createCDPSession();
  let world; // 选择扩展自己的执行环境，只替换授权/文件系统边界，不改生产逻辑。
  client.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.origin === env.origin && context.auxData?.type === 'isolated') world = context.id;
  });
  await client.send('Runtime.enable');
  await page.goto(env.baseUrl);
  await page.waitForSelector('#netdisk-saver-host');
  assert.ok(world, '应能读取隔离的扩展执行环境');
  const run = async expression => {
    const result = await client.send('Runtime.evaluate', { expression, contextId: world, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    return result.result.value;
  };
  await run(`(async () => {
    const dir = await navigator.storage.getDirectory();
    for (const kind of ['mapping','other']) await NSFileStore.saveHandle(await dir.getFileHandle(kind,{create:true}),kind);
  })()`);
  await page.reload(); await page.waitForSelector('#netdisk-saver-host');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-filename2').textContent === 'other');
  await page.click('pierce/#ns-launcher'); // 文件写入必须由用户在展开的面板内触发。
  return { page, run };
}

// 站点私有临时文件沿用原句柄键；模拟一次授权拒绝，通过显式补写恢复。
test('单页仅本地记录逐文件独立补写，暂存链接亦入映射，普通文本除外', async t => {
  const { page, run } = await recordFixture(t);
  await run(`globalThis.originalAppend = NSFileStore.appendText; NSFileStore.appendText = async (h,t) => {
    if(h.name === 'other') throw new Error('授权已失效'); await originalAppend(h,t);
  };`);
  await page.evaluate(() => {
    const panel = document.querySelector('#netdisk-saver-host').shadowRoot;
    panel.querySelector('.ns-link-input').value = 'https://pan.baidu.com/s/1abc';
    panel.getElementById('ns-otherlinks').value = ['https://pan.baidu.com/s/1abc', 'https://mypikpak.com/s/xyz?pwd=abcd',
      'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', '普通原文'].join('\n');
  });
  await page.click('pierce/#ns-localonly');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-status').textContent.includes('授权已失效'));
  const read = kind => run(`(async()=>await (await (await NSFileStore.loadHandle('${kind}')).getFile()).text())()`);
  const before = await read('mapping');
  assert.equal(before.trim().split('\n').length, 3); assert.match(before, /xyz.*提取码:abcd/);
  assert.match(before, /magnet:/); assert.doesNotMatch(before, /普通原文/);
  await run('NSFileStore.appendText = originalAppend; true');
  await page.click('pierce/#ns-retryfiles');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-retryfiles').hidden);
  assert.equal(await read('mapping'), before);
  const other = await read('other');
  assert.equal(other.trim().split('\n').length, 4); assert.match(other, /普通原文/);

  // 合成转存成功，但映射首次失败；重试不触发任何云端调用，也不写第三方文件。
  await run(`globalThis.calls = []; const realSend = chrome.runtime.sendMessage.bind(chrome.runtime); chrome.runtime.sendMessage = async m => {
    if (m.type.startsWith('panelFiles.')) return realSend(m);
    calls.push(m.type); return {ok:true,count:1,title:'合成资源'};
  }; NSFileStore.appendText = async () => {throw Error('授权暂失')}; true`);
  await page.click('pierce/#ns-save');
  await page.waitForFunction(() => {
    const panel = document.querySelector('#netdisk-saver-host').shadowRoot;
    return !panel.getElementById('ns-retryfiles').hidden && panel.querySelector('.ns-row-status').textContent.includes('已保存');
  });
  await run('NSFileStore.appendText = originalAppend; true');
  await page.click('pierce/#ns-retryfiles');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.getElementById('ns-retryfiles').hidden);
  assert.deepEqual(await run('calls'), ['validateLink','saveLink']);
  assert.equal(await read('other'), other);
  assert.equal((await read('mapping')).trim().split('\n').length, 4);
});

test('单页按分享和实际目录提交，混合结果只允许明确未提交者重试', async t => {
  const { page, run } = await recordFixture(t);
  await run(`globalThis.attempts = []; const realSend = chrome.runtime.sendMessage.bind(chrome.runtime); chrome.runtime.sendMessage = async m => {
    if (m.type.startsWith('panelFiles.')) return realSend(m);
    if (m.type === 'validateLink') return {ok:true,count:1};
    const id = NSParser.parseLink(m.text).shortSurl; attempts.push(id);
    if (id === 'retry' && attempts.filter(x=>x===id).length === 1) return {ok:false,retrySafe:true,message:'未提交'};
    if (id === 'lost') throw Error('通信断线');
    if (id === 'unknown') return {ok:false,message:'不明错误'};
    return {ok:true,count:1};
  }; true`);
  await page.evaluate(() => {
    const s = document.querySelector('#netdisk-saver-host').shadowRoot;
    s.querySelector('#ns-name').value = '目录一';
    for (const [i,id] of ['ok','ok?pwd=abcd','retry','lost','unknown'].entries()) {
      if (i) s.querySelector('#ns-addlink').click();
      [...s.querySelectorAll('.ns-link-input')].at(-1).value = 'https://pan.baidu.com/s/1' + id;
    }
  });
  const save = async () => {
    await page.click('pierce/#ns-save');
    await page.waitForFunction(() => !document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-save').disabled);
  };
  await save(); await save();
  assert.deepEqual(await run('attempts'), ['ok','retry','lost','unknown','retry']);
  const statuses = await page.evaluate(() => [...document.querySelector('#netdisk-saver-host').shadowRoot.querySelectorAll('.ns-row-status')].map(el=>el.textContent));
  for (const value of statuses.slice(0,3)) assert.match(value,/已保存/);
  for (const value of statuses.slice(3)) assert.match(value,/待确认/);
  assert.equal(await run("(async()=> (await (await (await NSFileStore.loadHandle('mapping')).getFile()).text()).trim().split('\\n').length)()"),2);
  await page.evaluate(() => {document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-name').value = '目录二';});
  await save();
  assert.deepEqual(await run('attempts'), ['ok','retry','lost','unknown','retry','ok','retry','lost','unknown']);
});

test('文件已提交但回报丢失，补写核对原文件与冻结文本', async t => {
  const { page, run } = await recordFixture(t);
  await run(`globalThis.append = NSFileStore.appendText; NSFileStore.appendText = async (h,text) => {
    await append(h,text); if (h.name === 'mapping') throw Error('close 回报丢失');
  }; true`);
  await page.evaluate(() => {
    const s = document.querySelector('#netdisk-saver-host').shadowRoot;
    s.querySelector('.ns-link-input').value = 'https://pan.baidu.com/s/1abc';
  });
  await page.click('pierce/#ns-localonly');
  await page.waitForFunction(() => !document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-retryfiles').hidden);
  const before = await run("(async()=>await (await (await NSFileStore.loadHandle('mapping')).getFile()).text())()");
  assert.match(before,/1abc/);
  await run('NSFileStore.appendText = append; true');
  // 名称相同也不能证明句柄相同；误选另一文件时不得把未知结果转写过去。
  await run(`(async()=>{globalThis.originalFile = await NSFileStore.loadHandle('mapping');
    globalThis.newFileHandle = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('new',{create:true})).getFileHandle('mapping',{create:true});
    window.showOpenFilePicker = async()=>[newFileHandle]; return true;})()`);
  await page.click('pierce/.ns-details summary'); // 展开文件控件后以真实鼠标选择和补写。
  const click = id => page.click('pierce/#' + id);
  await click('ns-pickfile');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-status').textContent.includes('已选择'));
  await click('ns-retryfiles');
  await page.waitForFunction(() => !document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-retryfiles').disabled);
  assert.equal(await run('(async()=> (await newFileHandle.getFile()).size)()'), 0);
  await run('window.showOpenFilePicker = async()=>[originalFile]; true');
  await click('ns-pickfile');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-status').textContent.includes('已选择'));
  await page.evaluate(() => {
    const s = document.querySelector('#netdisk-saver-host').shadowRoot;
    s.querySelector('.ns-link-input').value = 'https://pan.baidu.com/s/1changed';
  });
  await click('ns-retryfiles');
  await page.waitForFunction(() => document.querySelector('#netdisk-saver-host').shadowRoot.querySelector('#ns-retryfiles').hidden);
  assert.equal(await run("(async()=>await (await (await NSFileStore.loadHandle('mapping')).getFile()).text())()"), before);
});
