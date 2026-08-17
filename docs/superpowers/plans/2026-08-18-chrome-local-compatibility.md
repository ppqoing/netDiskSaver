# Chrome 本地兼容与自动测试实施计划

> **供执行代理使用：** 必须使用 `superpowers:executing-plans` 按任务执行；所有生产变更遵循测试先行，步骤使用复选框跟踪。

**目标：** 为扩展声明准确的 Chrome 最低版本，并让 `npm test` 自动在本机真实 Chrome 中验证扩展加载、后台规则、配置页和内容脚本。

**实现方式：** 保留现有 Manifest V3 与 `chrome.*` API，通过 `minimum_chrome_version` 明确兼容边界。新增基于 Puppeteer Core 的真实 Chrome 冒烟测试，与现有 Node.js 单元测试串行运行，不访问真实网盘或个人登录态。

**技术栈：** Manifest V3、Node.js 18+、`node:test`、Puppeteer Core 25.8.0、Google Chrome 101+。

## 全局约束

- 扩展版本保持 `1.0.0`。
- 最低 Chrome 版本为 `101`。
- 使用本机 Chrome，不下载额外 Chromium。
- Chrome 路径优先读取 `CHROME_BIN`，找不到浏览器时明确失败。
- 自动测试只访问扩展页面和本机回环 HTTP 页面。
- 不登录真实网盘、不读取个人 Cookie、不调用外部网盘接口。
- 测试结束后必须关闭浏览器和 HTTP 服务器，不在项目目录残留临时配置。

---

### 任务 1：声明并测试最低 Chrome 版本

**文件：**

- 修改：`tests/manifest.test.js`
- 修改：`manifest.json`

**接口：**

- 输入：当前清单对象 `manifest`。
- 输出：`manifest.minimum_chrome_version === "101"`。

- [ ] **步骤 1：添加失败的清单断言**

在 `tests/manifest.test.js` 添加：

```js
test('manifest supports Chrome 101 and newer', () => {
  assert.equal(manifest.minimum_chrome_version, '101');
});
```

- [ ] **步骤 2：运行目标测试并确认失败原因**

```powershell
node --test tests/manifest.test.js
```

预期：版本兼容测试失败，实际值为 `undefined`，其他清单测试通过。

- [ ] **步骤 3：写入最小清单变更**

在 `manifest.json` 的 `manifest_version` 后加入：

```json
"minimum_chrome_version": "101"
```

- [ ] **步骤 4：运行目标测试并确认通过**

```powershell
node --test tests/manifest.test.js
```

预期：清单测试全部通过。

- [ ] **步骤 5：提交清单兼容声明**

```powershell
git add manifest.json tests/manifest.test.js
git commit -m "feat: declare Chrome compatibility"
```

---

### 任务 2：增加真实 Chrome 冒烟测试

**文件：**

- 修改：`package.json`
- 创建：`package-lock.json`
- 创建：`tests/chrome/chrome-smoke.test.js`

**接口：**

- 输入：环境变量 `CHROME_BIN` 或操作系统默认 Chrome 路径。
- 输出：`npm run test:chrome`，成功时证明真实 Chrome 已加载当前项目扩展并通过关键运行检查。

- [ ] **步骤 1：确认 Chrome 测试命令尚不存在**

```powershell
npm run test:chrome
```

预期：失败并提示缺少 `test:chrome` 脚本。

- [ ] **步骤 2：安装固定的 Puppeteer Core 开发依赖**

```powershell
npm install --save-dev puppeteer-core@25.8.0
```

预期：更新 `package.json` 并创建 `package-lock.json`，不下载 Chromium。

- [ ] **步骤 3：配置分层测试命令**

将 `package.json` 的脚本改为：

```json
"scripts": {
  "test": "npm run test:unit && npm run test:chrome",
  "test:unit": "node --test tests/*.test.js",
  "test:chrome": "node --test tests/chrome/*.test.js"
}
```

- [ ] **步骤 4：创建 Chrome 冒烟测试入口与浏览器发现函数**

在 `tests/chrome/chrome-smoke.test.js` 使用 ESM 导入 `node:test`、`node:assert/strict`、`node:http`、`node:fs`、`node:os`、`node:path`、`node:child_process` 和 `puppeteer-core`。

实现 `findChromeExecutable()`：

```js
function findChromeExecutable() {
  const candidates = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);
  if (process.platform === 'win32') {
    candidates.push(
      join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
      join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
      join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      const found = spawnSync('which', [name], { encoding: 'utf8' });
      if (found.status === 0) candidates.push(found.stdout.trim());
    }
  }
  const executable = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!executable) {
    throw new Error(`未找到 Google Chrome。请设置 CHROME_BIN；已检查：${candidates.filter(Boolean).join(', ')}`);
  }
  return executable;
}
```

- [ ] **步骤 5：实现浏览器、扩展和本地页面测试生命周期**

在一个超时 60 秒的 `node:test` 测试中：

```js
const profileDir = await mkdtemp(join(tmpdir(), 'netdisk-saver-chrome-'));
const server = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><html><head><title>Chrome 冒烟测试</title></head><body>test</body></html>');
});

let browser;
try {
  browser = await puppeteer.launch({
    browser: 'chrome',
    executablePath: findChromeExecutable(),
    headless: true,
    pipe: true,
    enableExtensions: [root],
    userDataDir: profileDir,
  });
  // 执行下面各项断言。
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(profileDir, { recursive: true, force: true });
}
```

服务器必须在导航前通过 `server.listen(0, '127.0.0.1')` 启动，并从 `server.address().port` 取得端口。

- [ ] **步骤 6：验证后台 Service Worker、清单和 DNR 规则**

使用以下条件等待 Service Worker：

```js
const workerTarget = await browser.waitForTarget(
  (target) => target.type() === 'service_worker' && target.url().endsWith('/background.js'),
  { timeout: 20_000 }
);
const worker = await workerTarget.worker();
assert.ok(worker, '扩展后台 Service Worker 未启动');
const extensionId = new URL(workerTarget.url()).host;
```

在 Worker 上下文读取清单与规则并断言：

```js
const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.minimum_chrome_version, '101');
assert.equal(manifest.version, '1.0.0');

const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
assert.deepEqual(rules.map((rule) => rule.id).sort((a, b) => a - b), [1, 2, 3]);
```

- [ ] **步骤 7：验证配置页**

打开 `chrome-extension://${extensionId}/options/options.html`，断言标题为 `网盘快存 · 配置`，并确认以下选择器存在：

```js
for (const selector of [
  '#shortcut',
  '#rootpath',
  '#save',
  '[data-platform="baidu"]',
  '[data-platform="quark"]',
  '[data-platform="pikpak"]',
]) {
  assert.ok(await optionsPage.$(selector), `配置页缺少控件：${selector}`);
}
```

- [ ] **步骤 8：验证内容脚本与 Alt+Q 面板**

导航到本机测试页后等待 `#netdisk-saver-host`，确认 Shadow DOM 中 `#ns-panel` 初始隐藏。内容脚本会异步读取本地文件句柄，因此通过真实键盘事件短间隔重试 `Alt+Q`，直到面板可交互或超时：

```js
const deadline = Date.now() + 10_000;
while (Date.now() < deadline) {
  await page.keyboard.down('Alt');
  await page.keyboard.press('KeyQ');
  await page.keyboard.up('Alt');
  const isOpen = await page.evaluate(() => {
    const host = document.querySelector('#netdisk-saver-host');
    return host?.shadowRoot?.querySelector('#ns-panel')?.hidden === false;
  });
  if (isOpen) break;
  await delay(50);
}
```

- [ ] **步骤 9：运行 Chrome 冒烟测试**

```powershell
npm run test:chrome
```

预期：真实 Chrome 加载测试通过，进程结束后无浏览器和 HTTP 服务器残留。

- [ ] **步骤 10：提交 Chrome 测试工具链**

```powershell
git add package.json package-lock.json tests/chrome/chrome-smoke.test.js
git commit -m "test: add Chrome extension smoke tests"
```

---

### 任务 3：更新 Chrome 使用与测试文档

**文件：**

- 修改：`README.md`

**接口：**

- 输入：`test:unit`、`test:chrome`、`CHROME_BIN` 和 Chrome 101 最低版本。
- 输出：开发者可按 README 在 Chrome 中本地加载并自动测试扩展。

- [ ] **步骤 1：确认 README 尚未包含 Chrome 测试命令**

```powershell
$readme = Get-Content -Raw README.md
if ($readme.Contains('npm run test:chrome')) { throw 'README 已包含 Chrome 测试命令，基线无效。' }
```

预期：命令成功，说明新文档内容尚未添加。

- [ ] **步骤 2：更新支持环境、安装和构建说明**

在 README 中明确：

- Chrome 最低版本为 101。
- Chrome 地址栏打开 `chrome://extensions/`，开启开发人员模式并加载项目根目录。
- `npm run test:unit` 运行单元测试。
- `npm run test:chrome` 启动本机 Chrome 冒烟测试。
- `npm test` 自动运行两层测试。
- 默认路径找不到 Chrome 时使用：

```powershell
$env:CHROME_BIN = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run test:chrome
```

- [ ] **步骤 3：运行完整自动测试**

```powershell
npm test
```

预期：单元测试和真实 Chrome 冒烟测试全部通过。

- [ ] **步骤 4：检查并提交文档**

```powershell
git diff --check
git add README.md docs/superpowers/plans/2026-08-18-chrome-local-compatibility.md
git commit -m "docs: document Chrome testing"
```

---

### 任务 4：最终验证

**文件：** 无新增文件。

**接口：**

- 输入：完整工作树。
- 输出：兼容声明、单元测试、Chrome 冒烟测试和 Git 状态的最终证据。

- [ ] **步骤 1：运行全部测试**

```powershell
npm test
```

预期：所有测试通过且命令退出码为 0。

- [ ] **步骤 2：检查 JavaScript 语法与清单**

```powershell
Get-ChildItem api,content,lib,options,tests -Recurse -Filter *.js | ForEach-Object {
  node --check $_.FullName
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
node --check background.js
node -e "const m=require('./manifest.json'); if(m.minimum_chrome_version!=='101') process.exit(1)"
```

预期：全部成功退出。

- [ ] **步骤 3：确认工作区与提交历史**

```powershell
git status --short
git log --oneline -5
```

预期：工作区干净，最近提交包含设计、清单、Chrome 测试和 README 更新。
