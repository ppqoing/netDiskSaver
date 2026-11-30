import puppeteer from 'puppeteer-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// 所有新集成测试共用隔离启动与清理，禁止访问用户浏览器配置和公网 DNS。
export async function launchFixture(t, { html = '<!doctype html><title>测试页</title>', edge = false, headless = true, root, handleRequest, panelDomains, backgroundThrottling = false } = {}) {
  const project = root || resolve(dirname(fileURLToPath(import.meta.url)), '../../..'); // 扩展加载目录。
  const tempRoot = resolve(tmpdir());
  const profile = await mkdtemp(join(tempRoot, 'netdisk-batch-test-'));
  const server = createServer((request, response) => {
    if (handleRequest) return handleRequest(request, response);
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(html);
  });
  let browser; // 仅此测试拥有的浏览器实例。
  t.after(async () => {
    try { if (browser) await browser.close(); }
    finally {
      server.closeAllConnections();
      if (server.listening) await new Promise((done) => server.close(done));
      if (!resolve(profile).startsWith(tempRoot + sep) || !profile.includes('netdisk-batch-test-')) throw new Error('临时目录身份不匹配');
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  // 会话开关测试可完全退出并用同一临时配置重启；每次启动都记录独立进程并复用本机夹具。
  async function startBrowser() {
    browser = await puppeteer.launch({ browser: 'chrome', headless, pipe: true, userDataDir: profile, enableExtensions: [project],
      // 后台回归保留浏览器限速；缩短宽限期只用于测试，不修改用户浏览器设置。
      ignoreDefaultArgs: backgroundThrottling ? ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] : [],
      executablePath: edge ? (process.env.EDGE_BIN || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') : (process.env.CHROME_BIN || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'),
      args: ['--host-resolver-rules=MAP *.panel.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
        ...(backgroundThrottling ? ['--enable-features=IntensiveWakeUpThrottling:grace_period_seconds/1'] : []),
        '--explicitly-allowed-ports=' + server.address().port], // Windows 偶尔分配浏览器保留端口，只放行本次夹具的端口。
      protocolTimeout: 15000, defaultViewport: { width: 1200, height: 800 },
    });
    console.log(JSON.stringify({ testBrowserPid: browser.process().pid, startedAt: new Date().toISOString(), command: browser.process().spawnargs, port: server.address().port }));
    const target = await browser.waitForTarget((item) => item.type() === 'service_worker' && item.url().endsWith('/background.js'));
    const worker = await target.worker();
    // 只有测试真正操作网页面板时才预设域名，其余用例保留安装默认值。
    if (panelDomains) await worker.evaluate(domains => chrome.storage.local.set({ settings: { panelDomains: domains } }), panelDomains);
    const origin = 'chrome-extension://' + new URL(target.url()).hostname;
    return { browser, worker, origin, baseUrl: 'http://127.0.0.1:' + server.address().port, restart };
  }
  async function restart() { await browser.close(); return startBrowser(); }
  return startBrowser();
}
