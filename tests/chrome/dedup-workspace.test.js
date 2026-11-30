import test from 'node:test';
import assert from 'node:assert/strict';
import { launchFixture } from './helpers/batch-browser.js';

test('去重审核只有明确确认才提交，连点不会重用预览', async t => {
  const { browser, origin } = await launchFixture(t);
  const page = await browser.newPage();
  // 只替换扩展后台传输，保留实际页面、选择、模态框与点击事件。
  await page.evaluateOnNewDocument(() => {
    window.commands = [];
    chrome.runtime.sendMessage = async message => {
      if (message.type !== 'dedup.command') throw new Error('错误的去重消息通道');
      window.commands.push(message);
      switch (message.command) {
        case 'GET_STATE': return window.signedOut ? {ok:true, authenticated:false, accountView:'signed-out'} :
          { ok:true, authenticated:true, accountView:'test-view', activeScanId:'sample', scan:{status:'ready'} };
        case 'LIST_GROUPS': return { ok:true, groups:[{duplicateKey:'md5:a:5', members:[
          { id:'one', fullPath:'/保留/文件', sizeBytes:5 }, { id:'two', fullPath:'/副本/文件', sizeBytes:5, selected:true },
        ]}] };
        case 'GET_DELETE_PREVIEW': return { ok:true, selectedCount:1, selectedBytes:5, selectedGroupCount:1, paths:['/副本/文件'], confirmationId:'explicit' };
        case 'START_TRASH': return { ok:true, jobId:'test-job' };
        default: throw new Error('意外请求：' + message.command);
      }
    };
  });
  await page.goto(origin + '/dedup/dashboard/index.html');
  await page.waitForSelector('#open-trash-confirm:not(:disabled)');
  await page.click('#open-trash-confirm');
  await page.waitForSelector('dialog[open]');
  assert.match(await page.$eval('#confirm-paths', node => node.textContent), /副本/);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => commands.some(item => item.command === 'START_TRASH')), false);
  await page.click('#open-trash-confirm');
  await page.waitForSelector('dialog[open]');
  await page.$eval('#confirm-trash', button => { button.click(); button.click(); });
  assert.deepEqual(await page.evaluate(() => commands.filter(item => item.command === 'START_TRASH')), [
    { type:'dedup.command', command:'START_TRASH', scanId:'sample', confirmationId:'explicit' },
  ]);
  await page.waitForSelector('#open-trash-confirm:not(:disabled)');
  await page.click('#open-trash-confirm');
  await page.waitForSelector('dialog[open]');
  await page.evaluate(() => { window.signedOut = true; window.dispatchEvent(new Event('workbench:activate')); });
  await page.waitForFunction(() => !document.querySelector('dialog').open &&
    !document.querySelector('#virtual-content').textContent.includes('/副本/') &&
    !document.querySelector('#confirm-paths').textContent.includes('/副本/') &&
    document.querySelector('#start-scan').disabled);
});
