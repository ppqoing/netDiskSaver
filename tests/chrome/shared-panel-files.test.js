import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

// 在扩展自己的临时文件中验证追加；不读写真实用户文件，不需要网盘账号。
async function prepare(t, edge = false) {
  const env = await launchFixture(t, { edge, panelDomains: ['127.0.0.1'] });
  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html');
  await manager.evaluate(async () => {
    const { createBatchStore } = await import('/batch/store.js');
    const store = createBatchStore(), dir = await navigator.storage.getDirectory();
    for (const kind of ['mapping', 'other']) {
      const file = await dir.getFileHandle(kind + '.txt', { create: true });
      const writer = await file.createWritable(); await writer.write('保留原文'); await writer.close();
      await store.setHandle(kind, file);
    }
  });
  const page = await env.browser.newPage();
  await page.goto(env.baseUrl + '/entry');
  await page.waitForSelector('#netdisk-saver-host');
  return { env, manager, page };
}

// 从磁盘重新读取两个不同目标的最终字节，而非用界面提示推测已保存。
async function readFiles(manager) {
  return manager.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    return Promise.all(['mapping.txt', 'other.txt'].map(async name => (await (await dir.getFileHandle(name)).getFile()).text()));
  });
}

for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + ' 网页快存使用工作台选择的双文件，只接受用户点击，补写不重复', async t => {
  const { manager, page } = await prepare(t, edge);
  // 显式快捷键在新旧面板中都能打开，测试只针对文件行为。
  await page.keyboard.down('Alt'); await page.keyboard.press('q'); await page.keyboard.up('Alt');
  await page.waitForSelector('pierce/#ns-localonly', { visible: true });
  await page.$eval('pierce/.ns-link-input', input => { input.value = 'https://pan.baidu.com/s/1shared?pwd=abcd'; });
  await page.$eval('pierce/#ns-otherlinks', input => { input.value = '仅第三方文件记录的备注'; });
  await page.$eval('pierce/#ns-localonly', button => button.click());
  assert.equal(await page.$eval('pierce/#ns-localonly', button => button.disabled), false, '脚本模拟点击不得启动保存操作');
  await page.click('pierce/#ns-localonly');
  await page.waitForFunction(() => {
    const root = document.querySelector('#netdisk-saver-host').shadowRoot;
    return root.querySelector('#ns-status').textContent && !root.querySelector('#ns-localonly').disabled;
  });
  const [mapping, other] = await readFiles(manager);
  assert.ok(mapping.startsWith('保留原文\n') && mapping.includes('/1shared'), '设置中选择的映射文件应该收到网页保存的资源');
  assert.equal(mapping.trimEnd().split('\n').length, 2, '脚本合成点击不能额外写文件');
  assert.match(mapping, /提取码:abcd/); assert.doesNotMatch(mapping, /仅第三方/);
  assert.equal(other.trimEnd().split('\n').length, 3); assert.match(other, /仅第三方/);
  assert.equal(await page.$eval('pierce/#ns-retryfiles', btn => btn.hidden), true);
  await page.click('pierce/.ns-details summary');
  await page.click('pierce/#ns-file-settings');
  await manager.waitForFunction(() => new URL(location.href).searchParams.get('view') === 'settings' &&
    document.querySelector('#settings-frame')?.contentDocument?.querySelector('#authorize-mapping-file'));
});
