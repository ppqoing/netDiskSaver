import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('以前保存的偏好读取完成后才可编辑，慢读不会覆盖刚输入的域名', async t => {
  const env = await launchFixture(t);
  const page = await env.browser.newPage();
  await page.evaluateOnNewDocument(() => {
    if (!location.href.endsWith('/options/settings.html')) return;
    const get = chrome.storage.local.get.bind(chrome.storage.local); // 只延迟初次偏好读取，文件存储仍使用真实实现。
    chrome.storage.local.get = key => key === 'settings' ? new Promise(resolve => {
      window.finishInitialPreferences = () => resolve({settings:{panelDomains:['old.example'],rootPath:'/old'}});
    }) : get(key);
  });
  await page.goto(env.origin + '/options/settings.html');
  await page.waitForFunction(() => typeof window.finishInitialPreferences === 'function');
  assert.equal(await page.$eval('#panel-domains', el => el.matches(':disabled')), true, '读取旧设置前不可输入或提交');
  await page.evaluate(() => window.finishInitialPreferences());
  await page.waitForFunction(() => !document.querySelector('#panel-domains').matches(':disabled'));
  assert.equal(await page.$eval('#panel-domains', el => el.value), 'old.example');
});

// 使用隔离浏览器 OPFS 的真实可持久化句柄；仅替代系统选择和权限弹窗，绝不选用户文件。
test('设置两个文件独立选择授权、拒绝和取消保留目标，重开及批次更换实时共享', async t => {
  const env = await launchFixture(t);
  const page = await env.browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.fixturePermissions = {}; window.fixtureNextPermission = 'denied';
    FileSystemFileHandle.prototype.queryPermission = async function (options) {
      if (options.mode !== 'readwrite') throw new Error('必须查询读写权限');
      return window.fixturePermissions[this.name] || 'prompt';
    };
    FileSystemFileHandle.prototype.requestPermission = function (options) {
      if (!navigator.userActivation.isActive || options.mode !== 'readwrite') throw new Error('丢失用户点击或读写模式');
      window.fixturePermissions[this.name] = window.fixtureNextPermission;
      return Promise.resolve(window.fixtureNextPermission);
    };
    window.showOpenFilePicker = async () => {
      if (window.fixtureCancel) throw new DOMException('取消', 'AbortError');
      const directory = await navigator.storage.getDirectory();
      return [await directory.getFileHandle(window.fixtureName || '测试映射.txt', { create: true })];
    };
  });
  await page.goto(env.origin + '/options/settings.html');
  await page.waitForSelector('#mapping-file-state');
  await page.waitForFunction(() => document.querySelector('#mapping-file-state').textContent.includes('未选择'));
  await page.click('#select-mapping-file');
  await page.waitForFunction(() => document.querySelector('#mapping-file-state').textContent.includes('测试映射.txt'));
  assert.match(await page.$eval('#mapping-file-state', el => el.textContent), /待授权/);
  assert.match(await page.$eval('#other-file-state', el => el.textContent), /未选择/);
  await page.evaluate(() => { window.fixtureName = '测试第三方.txt'; });
  await page.click('#select-other-file');
  await page.waitForFunction(() => document.querySelector('#other-file-state').textContent.includes('测试第三方.txt'));
  await page.click('#authorize-mapping-file');
  await page.waitForFunction(() => document.querySelector('#mapping-file-state').textContent.includes('拒绝'));
  assert.match(await page.$eval('#mapping-file-state', el => el.textContent), /测试映射.txt/);
  assert.match(await page.$eval('#other-file-state', el => el.textContent), /测试第三方.txt.*待授权/);
  await page.evaluate(() => { window.fixtureCancel = true; });
  await page.click('#select-mapping-file');
  await page.waitForFunction(() => document.querySelector('#mapping-file-message').textContent.includes('取消'));
  assert.match(await page.$eval('#mapping-file-state', el => el.textContent), /测试映射.txt/);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#mapping-file-state')?.textContent.includes('测试映射.txt'));
  await page.evaluate(() => { window.fixtureNextPermission = 'granted'; });
  await page.click('#authorize-mapping-file');
  await page.waitForFunction(() => document.querySelector('#mapping-file-state').textContent.includes('已授权读写'));
  // 另一批次入口与设置读取同一 IndexedDB handles，不触及文件正文。
  const batch = await env.browser.newPage();
  await batch.goto(env.origin + '/batch/manager.html');
  await batch.evaluate(() => {
    FileSystemFileHandle.prototype.requestPermission = function (options) {
      if (!navigator.userActivation.isActive || options.mode !== 'readwrite') throw new Error('批次丢失用户点击或读写模式');
      return Promise.resolve('granted');
    };
    window.showOpenFilePicker = async () => {
      const handle = await (await navigator.storage.getDirectory()).getFileHandle('批次选择.txt', { create: true });
      return [handle];
    };
  });
  await batch.$eval('#pick-mapping', button => { button.closest('details').open = true; });
  await batch.click('#pick-mapping');
  await batch.waitForFunction(() => document.querySelector('#file-note').textContent.includes('批次选择.txt') || document.querySelector('#message').textContent);
  assert.match(await batch.$eval('#file-note', element => element.textContent), /批次选择.txt/, await batch.$eval('#message', element => element.textContent));
  await page.waitForFunction(() => document.querySelector('#mapping-file-state').textContent.includes('批次选择.txt'));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#mapping-file-state')?.textContent.includes('批次选择.txt'));
  const selection = await page.evaluate(async () => {
    const { createBatchStore } = await import('../batch/store.js');
    const store = createBatchStore();
    return { name: (await store.getHandle('mapping')).name, other: (await store.getHandle('other')).name };
  });
  assert.deepEqual(selection, { name: '批次选择.txt', other: '测试第三方.txt' });
});
