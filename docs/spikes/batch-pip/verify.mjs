import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

// 仅加载此目录的验证扩展，绝不加载用户的真实浏览器配置或正式插件。
const root = dirname(fileURLToPath(import.meta.url));
const temporaryRoot = resolve(tmpdir()); // 临时配置的明确父目录，清理前再次核对。
const profile = await mkdtemp(join(temporaryRoot, 'netdisk-saver-pip-'));
const report = { startedAt: new Date().toISOString(), checks: [], errors: [] }; // 本次实测证据。
let browser; // 本任务独占的 Edge 实例，结束时正常关闭。

// 在真实浮窗里通过键盘编辑，避免仅修改 DOM 而跳过输入交互。
async function fill(page, selector, value) {
  await page.click(selector);
  await page.keyboard.down('Control');
  await page.keyboard.press('A');
  await page.keyboard.up('Control');
  await page.keyboard.type(value);
}

// 从扩展页读取真实浏览器窗口元数据，确认置顶属性而非只观察样式。
async function windows(page) {
  return page.evaluate(() => chrome.windows.getAll({ populate: true }));
}

// 打开新浮窗并取得其独立页面，所有操作仍由管理页按钮的实际点击触发。
async function openPip(manager) {
  const known = new Set(browser.targets()); // 过滤已有标签与后台目标。
  console.log('打开浮窗：先激活宿主管理页');
  await manager.bringToFront();
  console.log('打开浮窗：点击打开按钮');
  await manager.click('#open-pip');
  console.log('打开浮窗：等待独立窗口');
  await manager.waitForFunction(() => !!window.documentPictureInPicture?.window, { timeout: 10_000 });
  const target = await browser.waitForTarget((item) => !known.has(item) && item.type() !== 'service_worker', { timeout: 10_000 });
  const page = await target.asPage(); // 画中画由 Chromium 暴露为独立浏览器目标。
  await page.waitForSelector('#name-0', { timeout: 10_000 });
  console.log('打开浮窗：控件已就绪');
  return page;
}

try {
  browser = await puppeteer.launch({
    browser: 'chrome',
    executablePath: process.env.EDGE_BIN || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: false,
    pipe: true,
    enableExtensions: [root],
    userDataDir: profile,
    defaultViewport: null,
    timeout: 30_000,
    protocolTimeout: 15_000,
  });
  report.browser = await browser.version();
  report.browserPid = browser.process().pid;
  report.profile = profile;
  console.log(JSON.stringify({ stage: 'browser-started', ...report }));
  const worker = await browser.waitForTarget((target) => target.type() === 'service_worker' && target.url().endsWith('/worker.js'), { timeout: 15_000 });
  const origin = 'chrome-extension://' + new URL(worker.url()).hostname; // 扩展协议在 Node 中没有标准 origin，明确用动态 ID 构建地址。
  const manager = await browser.newPage(); // 独立管理页必须保持打开。
  manager.on('pageerror', (error) => report.errors.push(error.message));
  await manager.goto(origin + '/manager.html');
  await manager.waitForFunction(() => document.getElementById('saved')?.textContent === '演示数据就绪');
  report.apiAvailable = await manager.evaluate(() => 'documentPictureInPicture' in window);
  assert.equal(report.apiAvailable, true, '此 Edge 扩展页未提供文档画中画 API');
  const pip = await openPip(manager); // 首次打开的真实置顶窗口。
  pip.on('pageerror', (error) => report.errors.push(error.message));
  report.initialWindows = await windows(manager);
  assert.ok(report.initialWindows.some((item) => item.alwaysOnTop), '浏览器未报告置顶窗口');
  report.checks.push('扩展页打开文档画中画，浏览器报告 alwaysOnTop=true');

  await fill(pip, '#name-0', '批量验证：已编辑的资源名称');
  await fill(pip, '#pwd-0', '9x8y');
  await fill(pip, '#archivePwd-0', '演示解压密码');
  await pip.select('#mode-0', 'local');
  await manager.waitForFunction(async () => {
    const state = (await chrome.storage.local.get('batch-pip-spike'))['batch-pip-spike']; // 已实际落盘的编辑值。
    return state?.[0]?.name === '批量验证：已编辑的资源名称' && state[0].pwd === '9x8y'
      && state[0].archivePwd === '演示解压密码' && state[0].mode === 'local';
  });
  report.checks.push('浮窗真实键盘编辑名称、提取码、解压密码及逐条切换保存方式成功');

  const other = await browser.newPage(); // 模拟切换到无关标签，不读取用户页面。
  await other.goto(origin + '/resource.html?unrelated=1');
  for (let index = 0; index < 3; index += 1) {
    await other.bringToFront();
    await manager.bringToFront();
  }
  await other.bringToFront();
  assert.equal(await pip.$eval('#name-0', (element) => element.value), '批量验证：已编辑的资源名称');
  assert.equal(await pip.$eval('#pwd-0', (element) => element.value), '9x8y');
  assert.ok((await windows(manager)).some((item) => item.alwaysOnTop));
  report.checks.push('往返切换标签三轮后浮窗仍置顶，编辑内容未变化');

  for (const kind of ['source', 'share', 'target']) {
    await pip.click('#jump-' + kind + '-0');
    await manager.waitForFunction(async (expected) => (await chrome.tabs.query({ active: true })).some((tab) => tab.url === expected), {}, origin + '/resource.html?item=0&kind=' + kind);
  }
  await pip.click('#jump-source-0');
  report.sourceTabCount = await manager.evaluate(async (expected) => (await chrome.tabs.query({})).filter((tab) => tab.url === expected).length, origin + '/resource.html?item=0&kind=source');
  assert.equal(report.sourceTabCount, 1, '重复跳转不应重复打开同一标签');
  report.checks.push('原帖、分享页、保存目录三个跳转入口均成功，重复跳转复用已有标签');
  await pip.screenshot({ path: join(root, 'pip-preview.png') });

  await manager.evaluate(() => documentPictureInPicture.window.close());
  await manager.waitForFunction(() => document.getElementById('host').contains(document.getElementById('workspace')));
  assert.equal(await manager.$eval('#name-0', (element) => element.value), '批量验证：已编辑的资源名称');
  report.checks.push('关闭浮窗后控件回到管理页，编辑值保留');
  await manager.reload();
  await manager.waitForSelector('#name-0');
  assert.equal(await manager.$eval('#name-0', (element) => element.value), '批量验证：已编辑的资源名称');
  assert.equal(await manager.$eval('#archivePwd-0', (element) => element.value), '演示解压密码');
  report.checks.push('管理页刷新后从本地存储恢复编辑内容');

  console.log('开始验证宿主关闭场景');
  const reopened = await openPip(manager); // 再次打开以验证宿主关闭的生命周期限制。
  const closed = new Promise((resolveClosed) => reopened.once('close', resolveClosed));
  await manager.close();
  console.log('宿主管理页已关闭');
  await Promise.race([closed, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('关闭管理页后浮窗未按预期关闭')), 5000); // 有界等待且不阻止 Node 正常退出。
    timer.unref();
  })]);
  assert.ok(reopened.isClosed());
  report.checks.push('关闭宿主管理页会同时关闭浮窗：正式功能必须明确提示此限制');
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  process.exitCode = 1;
} finally {
  if (browser) {
    await browser.close();
    report.browserClosed = browser.process().exitCode !== null;
  }
  const resolvedProfile = resolve(profile); // 只清理本次 mkdtemp 返回的精确目录。
  assert.ok(resolvedProfile.startsWith(temporaryRoot + sep) && resolvedProfile.split(sep).at(-1).startsWith('netdisk-saver-pip-'));
  await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 3 });
  report.profileRemoved = true;
  report.finishedAt = new Date().toISOString();
  await writeFile(join(root, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
