import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';
import {unpackRelease} from '../helpers/unpack-release.js';
const exec = promisify(execFile);

for (const edge of [false, true]) test((edge ? 'Edge' : 'Chrome') + ' 解压后的合并包可独立加载、批量记录和打开真实去重后台', { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'netdisk-package-browser-'));
  const archive = process.env.BATCH_PACKAGE || join(directory, 'release.zip'); const unpacked = join(directory, 'unpacked');
  let env;
  try {
    if (!process.env.BATCH_PACKAGE) await exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve('scripts/package.ps1'), '-DestinationPath', archive]);
    await unpackRelease(archive,unpacked);
    env = await launchFixture(t, { root: unpacked, edge, html: '<title>发布包测试</title><article>magnet:?xt=urn:btih:0123456789012345678901234567890123456789</article>' });
    const source = await env.browser.newPage(); await source.goto(env.baseUrl);
    const windowId = await env.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].windowId, source.url());
    const page = await env.browser.newPage(); await page.goto(env.origin + '/batch/manager.html?windowId=' + windowId);
    await page.waitForFunction(() => !document.querySelector('#create-batch').disabled); await page.click('#create-batch');
    await page.waitForFunction(() => !document.querySelector('#start').disabled); await page.click('#start');
    await page.waitForFunction(() => document.querySelector('.resource-card')?.textContent.includes('本地已入库'));
    const result = await page.evaluate(async () => chrome.runtime.sendMessage({ type: 'batch.export', batchId: new URL(location.href).searchParams.get('batchId') }));
    assert.equal(result.report.resources.length, 1); assert.equal(result.report.resources[0].status, 'local_saved');
    assert.equal(await source.$('#netdisk-saver-host'), null, '发布包默认隐藏面板仍可完成批量任务');
    await page.click('[data-view="settings"]');
    await page.waitForFunction(() => document.querySelector('#settings-frame')?.contentDocument?.querySelector('#rootpath')?.value);
    const settings = page.frames().find(item => item.url().endsWith('/options/settings.html'));
    await settings.type('#panel-domains', '127.0.0.1'); await settings.click('#save');
    await source.waitForSelector('#netdisk-saver-host'); // 设置仍在前台时，后台网页已同步挂载图标。
    await source.bringToFront(); // 已经扫描并入库的网页直接显示对应记录，不再打开空快存表单。
    const reviewElement = await source.waitForSelector('pierce/#ns-review-frame', {visible:true});
    const review = await reviewElement.contentFrame();
    await review.waitForFunction(() => document.querySelector('.resource-card .save-state')?.textContent.includes('本地已入库'));
    assert.equal(await review.$eval('.resource-card input[name=url]', el => el.disabled), true, '已入库的链接不可重置');
    await source.click('pierce/#ns-view-quick');
    await source.waitForSelector('pierce/#ns-localonly', {visible:true});
    const fresh = await env.browser.newPage(); await fresh.goto(env.baseUrl + '/not-scanned');
    await fresh.waitForSelector('pierce/#ns-launcher', {visible:true});
    assert.equal(await fresh.$eval('pierce/#ns-panel', el => el.hidden), true, '尚未扫描的网页只显示图标');
    await page.bringToFront();
    await settings.waitForFunction(() => ['mapping','other'].every(kind => document.querySelector('#' + kind + '-file-state').textContent.includes('未选择')));
    for (const kind of ['mapping','other']) {
      assert.equal(await settings.$eval('#authorize-' + kind + '-file', el => el.disabled), true, '未选择目标不能申请权限');
    }
    await page.click('[data-view="dedup"]');
    await page.waitForFunction(() => document.querySelector('#dedup-frame')?.contentDocument?.querySelector('#start-scan'));
    const frame = page.frames().find(item => item.url().endsWith('/dedup/dashboard/index.html'));
    const state = await frame.evaluate(() => chrome.runtime.sendMessage({type:'dedup.command',command:'GET_STATE'}));
    assert.equal(state.ok, true); assert.equal(state.authenticated, false); // 新配置不包含旧插件的登录信息。
  } finally {
    if (env?.browser.connected) await env.browser.close();
    assert.ok(directory.startsWith(join(tmpdir(), 'netdisk-package-browser-')));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
});
