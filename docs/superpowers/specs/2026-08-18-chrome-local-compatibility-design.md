# Chrome 本地兼容与自动测试设计

## 目标

让网盘快存可以在 Google Chrome 中通过“加载已解压的扩展程序”稳定运行，并为本地开发提供一条能够自动启动真实 Chrome、加载扩展并验证关键运行路径的测试命令。

本次范围仅覆盖 Chrome 本地安装和使用，不包含 Chrome 应用商店图标、商店素材、隐私政策页面或上架流程。扩展版本保持 `1.0.0`。

## 现状

项目已经使用 Manifest V3、`chrome.*` API、后台 Service Worker 和 `declarativeNetRequest`，主体代码与 Chrome 兼容。当前缺口是：

- 清单没有声明最低 Chrome 版本。
- 现有测试全部运行在 Node.js 模拟环境，不能证明 Chrome 能实际加载扩展。
- 没有自动验证后台 Service Worker、会话级 DNR 规则、配置页和内容脚本。

当前 DNR 规则使用 `initiatorDomains`，Chrome 从 101 版本开始支持该字段，因此最低版本设为 Chrome 101。

## 方案

### 清单兼容声明

在 `manifest.json` 增加：

```json
"minimum_chrome_version": "101"
```

现有 `manifest_version: 3`、权限、后台 Service Worker 和内容脚本配置保持不变，不引入浏览器兼容层，也不把 `chrome.*` 替换为 `browser.*`。

### 测试分层

测试分为两层：

1. Node.js 单元测试继续验证解析、消息路由、鉴权快照和 API 行为。
2. Chrome 冒烟测试使用 Puppeteer Core 启动本机 Chrome，加载项目根目录作为未打包扩展，验证真实浏览器运行环境。

`package.json` 提供以下命令：

- `npm run test:unit`：只运行现有 Node.js 单元测试。
- `npm run test:chrome`：只运行 Chrome 冒烟测试。
- `npm test`：依次执行单元测试和 Chrome 冒烟测试；任一阶段失败即返回非零状态。

Puppeteer 使用 `puppeteer-core` 开发依赖，不下载额外 Chromium。

### Chrome 浏览器发现

Chrome 冒烟测试按以下顺序寻找浏览器：

1. 环境变量 `CHROME_BIN` 指定的可执行文件。
2. Windows 的系统级、32 位系统级和当前用户 Chrome 默认路径。
3. macOS 的 Google Chrome 默认应用路径。
4. Linux 常见的 `google-chrome`、`google-chrome-stable`、`chromium` 和 `chromium-browser` 命令。

找不到浏览器时，测试必须明确失败并提示通过 `CHROME_BIN` 指定路径，不能静默跳过。

### Chrome 冒烟测试

测试使用临时浏览器配置目录，结束后关闭 Chrome 并清理临时目录。测试过程如下：

1. 以无头模式启动 Chrome，并通过 Puppeteer 的扩展加载能力加载项目根目录。
2. 等待扩展后台 Service Worker 出现，从其 `chrome-extension://<id>/background.js` 地址取得扩展 ID。
3. 在 Service Worker 上下文读取 `chrome.runtime.getManifest()`，确认：
   - `manifest_version` 为 `3`；
   - `minimum_chrome_version` 为 `101`；
   - 扩展版本为 `1.0.0`。
4. 读取 `chrome.declarativeNetRequest.getSessionRules()`，确认百度、夸克和 PikPak 对应的 3 条请求头规则已安装。
5. 打开 `chrome-extension://<id>/options/options.html`，确认配置页标题、快捷键输入框、保存按钮和三个平台登录区域存在。
6. 启动仅监听本机回环地址的临时 HTTP 页面，让内容脚本注入该页面；模拟 `Alt+Q` 后确认 Shadow DOM 中的悬浮面板从隐藏状态切换为显示状态。

测试不登录真实网盘、不调用外部网盘接口、不读取个人 Cookie，也不验证 File System Access 的系统文件选择器。

## 数据与控制流

```text
npm test
  ├─ Node.js 单元测试
  └─ Chrome 冒烟测试
       ├─ 发现本机 Chrome
       ├─ 启动临时 Chrome 配置
       ├─ 加载项目根目录扩展
       ├─ 检查 Service Worker 与 DNR
       ├─ 检查配置页
       └─ 检查本地网页内容脚本与 Alt+Q 面板
```

测试运行产生的浏览器配置和本地服务器只在测试进程生命周期内存在，不写入项目源码目录。

## 错误处理

- Chrome 路径无效：显示被检查的路径和 `CHROME_BIN` 用法。
- Service Worker 未启动：在超时后报告扩展未成功加载。
- DNR 规则缺失：报告实际规则 ID 和预期规则 ID。
- 配置页控件缺失：报告具体 CSS 选择器。
- 内容脚本或面板未显示：报告页面地址、宿主元素和 Shadow DOM 检查结果。
- 无论测试成功或失败，都关闭浏览器和本地 HTTP 服务器。

## 文件变更

- 修改 `manifest.json`：声明最低 Chrome 版本。
- 修改 `tests/manifest.test.js`：校验最低 Chrome 版本。
- 修改 `package.json`：增加分层测试命令和 Puppeteer Core 开发依赖。
- 创建 `package-lock.json`：锁定测试依赖版本。
- 创建 `tests/chrome/chrome-smoke.test.js`：真实 Chrome 冒烟测试。
- 修改 `README.md`：说明 Chrome 本地安装、`CHROME_BIN` 和自动测试命令。

## 验收标准

- `npm run test:unit` 全部通过。
- `npm run test:chrome` 能在本机 Chrome 中加载扩展并通过全部冒烟检查。
- `npm test` 自动依次运行两层测试并成功退出。
- 原有 Edge 安装与使用方式不受影响。
- 工作区不残留临时 Chrome 配置目录或测试服务器进程。
