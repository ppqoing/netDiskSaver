# 迅雷功能重写推荐方案：网页上下文 API 桥

## 背景

扩展 `0.3.5` 已能从 `pan.xunlei.com` 同步同一网页登录会话中的 access token、refresh token、设备签名和设备 ID。当前网页登录有效，官网页面可以读取容量和文件列表，但扩展后台直接调用 `https://api-pan.xunlei.com/drive/v1/about` 仍稳定返回 `code=3：请求参数缺失`。

已确认以下事实：

- 用户实际加载的是 `0.3.5`。
- `pan.xunlei.com` 网页已登录且可正常读取文件。
- 官网 `/drive/v1/about` 不要求固定的 `space` 查询参数。
- 官网 SDK 的设备 ID、设备签名和基础请求头生成规则与当前扩展一致。
- 官网仅在开发模式添加 `x-request-id`，它不是生产请求的固定必填头。

剩余差异位于请求执行上下文。扩展 service worker 发出的请求即使改写 `Origin` 和 `Referer`，仍不能完整复现网页请求的浏览器来源、Cookie、`Sec-Fetch-*` 和风控上下文。因此不再继续追加猜测性请求头，改为从已登录的迅雷网页标签页调用迅雷 API。

## 目标

1. 继续使用迅雷 API 完成登录检查、分享校验、目录创建和转存，不使用 DOM 点击自动化。
2. 所有迅雷用户及网盘 API 请求都在已登录的 `pan.xunlei.com` 页面主世界中执行。
3. 保留当前网页登录和登录态同步方式，不恢复二维码、账号密码或安卓客户端登录。
4. 页面请求桥只能访问明确允许的迅雷域名、路径、方法和请求头，不能成为任意网络代理。
5. 找不到可用网页标签页时给出可操作提示，不回退到扩展后台直连。
6. 不修改 PikPak、百度、夸克和本地文件保存流程。
7. 任何日志、错误或诊断信息均不得包含完整 token、Cookie 或设备签名。

## 非目标

- 不调用或依赖迅雷网页中经过混淆的内部 JavaScript 模块对象。
- 不模拟鼠标点击、键盘输入或页面控件操作。
- 不绕过服务端 captcha、人机验证、账号限制或会员限制。
- 不提供无网页标签页运行的迅雷后台模式。
- 不把迅雷凭证上传到任何第三方服务器。
- 不重构其他网盘适配器。

## 方案选择

### 采用：受限网页上下文 API 桥

service worker 使用 `chrome.scripting.executeScript`，将一个自包含的请求函数执行在已登录 `pan.xunlei.com` 标签页的 `MAIN` world。请求仍访问迅雷现有 API，只是由官网页面上下文发出。

优点：

- 浏览器自动提供与官网一致的页面 Origin、Referer、Cookie 和 Fetch 元数据。
- 不依赖网页 DOM 结构，也不依赖混淆模块名。
- 业务层仍保持现有 API 调用模型，改动可以集中在传输层。

代价：

- 迅雷操作期间必须保留至少一个已登录的 `pan.xunlei.com` 标签页。
- 网页关闭、导航或休眠会导致本次请求失败，需要重新打开页面。

### 不采用：继续扩展后台直连

继续添加请求头无法控制全部浏览器生成的 Fetch 元数据，且已经多次出现补齐一个字段后仍返回 `code=3` 的情况。该方案不再作为回退路径。

### 不采用：直接调用网页内部 SDK 对象

官网代码经过打包和混淆，内部模块标识、对象路径及初始化顺序可能随发布变化。直接调用这些对象比受限原生 `fetch` 更脆弱。

## 架构

重写后的迅雷流程分为三个组件：

1. `api/xunlei.js`
   - 保留迅雷业务语义：登录检查、token 刷新、分享信息、文件列表、目录创建和批量转存。
   - 负责构造经过白名单约束的 URL、方法、查询参数、JSON body 和鉴权请求头。
   - 不再直接调用全局 `fetch`。

2. `api/xunlei-page-bridge.js`
   - 查找 `https://pan.xunlei.com/*` 的可用标签页。
   - 在执行前和页面函数内部各进行一次请求白名单校验。
   - 通过 `chrome.scripting.executeScript({ world: 'MAIN' })` 执行自包含页面请求函数。
   - 将结果标准化为 `{ status, ok, json }`，不回传请求头、token 或 Cookie。

3. `pan.xunlei.com` 页面上下文
   - 使用浏览器原生 `fetch` 发起请求，并设置 `credentials: 'include'`。
   - 仅解析 JSON 响应；非 JSON 响应只返回 HTTP 状态和固定错误类型。
   - 页面函数不读取或修改 DOM，不调用网页内部模块，不持久化任何数据。

数据流：

```text
配置页/悬浮面板
  -> background.js 路由
  -> api/xunlei.js 业务请求
  -> xunlei-page-bridge 双重白名单校验
  -> 已登录 pan.xunlei.com 标签页 MAIN world
  -> api-pan.xunlei.com 或 xluser-ssl.xunlei.com
  -> 标准化 JSON 响应
  -> api/xunlei.js 错误映射/业务处理
  -> 调用方
```

## 标签页选择与生命周期

- 使用 `chrome.tabs.query({ url: ['https://pan.xunlei.com/*'] })` 查找候选。
- 优先选择 `status === 'complete'` 且当前 URL 仍属于 `https://pan.xunlei.com` 的标签页；多个候选时选择最近访问的可用标签页，缺少 `lastAccessed` 时使用稳定的标签页 ID 排序。
- 查询后、注入前和页面函数执行时都重新验证页面 origin，防止标签页在异步间隙导航到其他站点。
- 页面关闭、丢弃、导航或脚本注入失败统一映射为 `needs_web_context`。
- 不自动创建隐藏标签页，也不在每次检查登录状态时打断用户。
- 用户通过现有“网页登录”按钮打开官网；迅雷操作期间需要保持该页面打开。

## 请求白名单

允许的目标仅包括：

| Origin | Path | Method |
| --- | --- | --- |
| `https://api-pan.xunlei.com` | `/drive/v1/about` | `GET` |
| `https://api-pan.xunlei.com` | `/drive/v1/share` | `GET` |
| `https://api-pan.xunlei.com` | `/drive/v1/share/detail` | `GET` |
| `https://api-pan.xunlei.com` | `/drive/v1/files` | `GET`, `POST` |
| `https://api-pan.xunlei.com` | `/drive/v1/share:batch_save` | `POST` |
| `https://xluser-ssl.xunlei.com` | `/v1/auth/token` | `POST` |

允许传入页面函数的请求头仅包括：

- `Accept`
- `Authorization`
- `Content-Type`
- `X-Client-ID`
- `X-Client-Version`
- `X-SDK-Version`
- `X-Protocol-Version`
- `X-Device-ID`
- `X-Device-Sign`
- `X-Captcha-Token`

页面桥拒绝 URL 用户信息、非 HTTPS、未知 origin、未知 path、未知 method、重定向后的未知 origin 和额外请求头。查询参数和 JSON body 继续由 `api/xunlei.js` 的固定业务方法生成，不接受外部调用方提供任意 URL。

## 登录态与 token

- 保留 `AuthSnapshot` schema version 2，现有用户无需清除或迁移存储。
- `content/token-sync.js` 继续从官方网页同步同一会话的 access/refresh token、设备和 captcha 信息。
- 同步去重签名必须包含 `deviceId`、`deviceSign` 和 `clientVersion`，保证 token 未变化但网页设备上下文更新时仍会重新同步。
- access token 到期时，refresh 请求同样通过网页请求桥发送，并将服务端轮换后的 token 原子保存到扩展快照。
- 页面请求只接收当前调用所需的快照字段，不读取或输出全部扩展存储。
- 未知 client ID、缺少设备 ID 或设备签名时在调用页面桥前失败，避免发送不完整请求。

## Captcha 处理

- 不在业务请求前主动初始化 captcha。
- 请求携带当前快照中已同步的 `X-Captcha-Token`。
- 服务端返回 captcha 错误时，继续使用现有有限重试规则：只有同步到一枚更新且不同的 captcha token 后才重试一次。
- 没有更新 token 时返回 `needs_web_verification`，提示用户在官方网页完成验证。
- 不尝试绕过、伪造或自动破解 captcha。

## 错误模型

新增错误原因：

```js
{
  ok: false,
  reason: 'needs_web_context',
  message: '请打开并保持迅雷云盘网页处于登录状态后重试',
  diagnostics: {
    transport: 'xunlei_page',
    hasCandidateTab: boolean,
    errorCode: number,
    httpStatus: number
  }
}
```

错误映射：

- 没有标签页、标签页已关闭或导航：`needs_web_context`。
- 页面存在但没有同步快照：`missing_snapshot`。
- 设备上下文不完整：`missing_device_context`。
- access/refresh token 被拒绝：沿用 `access_expired` / `refresh_rejected`。
- captcha 必需或失效：`needs_web_verification`。
- 迅雷业务错误：`api_error`，保留脱敏后的错误码、描述和 HTTP 状态。
- 页面函数异常和非 JSON 响应：`page_transport_error`，不包含原请求头或响应正文。

配置页为 `needs_web_context` 增加明确提示。不得把该错误显示成“重新登录”，除非网页本身确实未登录。

## Manifest 与请求头规则

- `manifest.json` 增加 `scripting` 权限。
- 保留 `https://pan.xunlei.com/*` host permission，供标签页查询和主世界注入使用。
- 删除针对迅雷 API 域名的 DNR `Origin` / `Referer` 改写规则；网页请求会自然携带官网上下文。
- 迅雷请求不再使用扩展后台直连，因此移除不再需要的迅雷 API host permissions；如果 Edge 对页面跨域请求仍依赖官网自身 CORS，则由官网当前网页行为决定，不以扩展权限绕过。
- 版本升级为 `0.4.0`，表示迅雷传输架构发生变化。

## 安全与隐私

- 页面桥同时在 service worker 和 MAIN world 内校验 origin、path、method 和 headers。
- 只有扩展内部的 `api/xunlei.js` 能调用页面桥；不新增接受任意页面 URL 的 runtime 消息。
- 不向页面 DOM、`window.postMessage`、控制台或错误信息写入 token。
- `executeScript` 参数中的凭证只进入已登录的迅雷官方页面，该页面本身已经持有相同会话凭证。
- 返回值不包含请求头、Cookie、原始非 JSON 响应或可复用凭证。
- 日志仅允许记录固定路径、HTTP 状态、错误码和布尔诊断字段。

## 测试设计

### 页面桥单元测试

- 从多个标签页中稳定选择已完成加载的 `pan.xunlei.com` 标签页。
- 没有候选标签页时返回 `needs_web_context`，且不执行脚本。
- 标签页在查询后导航到其他 origin 时拒绝执行。
- 未知 origin、path、method 或 header 被双重白名单拒绝。
- 页面请求使用 `credentials: 'include'`，只返回 `{ status, ok, json }`。
- 非 JSON、脚本注入失败和标签页关闭被映射为脱敏错误。

### 迅雷 API 回归测试

- `checkLogin()` 的 `/drive/v1/about` 通过页面桥发送，禁止调用 service worker 的全局 `fetch`。
- token refresh 通过页面桥发送，并保存轮换后的 access/refresh token。
- 分享校验只访问 `/share` 和必要时的 `/share/detail`。
- 目录查询、目录创建和 `share:batch_save` 全部通过页面桥。
- 缺少设备上下文时不执行页面脚本。
- captcha 仍只允许更新后重试一次。

### Manifest 与其他平台回归测试

- manifest 版本为 `0.4.0`，包含 `scripting` 权限和 `pan.xunlei.com` host permission。
- 迅雷 DNR 规则和不再需要的 API host permissions 已移除。
- PikPak、百度、夸克现有测试保持通过。
- 所有修改文件通过 `node --check`，完整 `npm test` 为零失败。

### Edge 手工验收

1. 重新加载 `0.4.0` 扩展并接受新增的 `scripting` 权限。
2. 通过扩展打开 `pan.xunlei.com`，完成登录并保持标签页打开。
3. 等待一次登录态同步，然后刷新登录状态；应显示容量信息。
4. 校验一个有效迅雷分享链接。
5. 转存到不存在的嵌套目录，确认目录创建和批量转存成功。
6. 关闭迅雷标签页后重试，应显示“请打开并保持迅雷云盘网页”，且不发送后台直连请求。
7. 重新打开已登录网页后重试，无需再次输入账号密码。
8. 检查扩展 service worker 控制台和配置页，确认没有完整凭证输出。

## 迁移与兼容性

- `AuthSnapshot` 不升级 schema，已有登录态继续使用。
- 首次升级后用户只需重新加载扩展并打开一次已登录的迅雷网页。
- 不自动清除迅雷网页登录态、Cookie 或 localStorage。
- PikPak 的 `.com` API 和当前正常登录流程保持不变。
- 如果网页上下文请求仍返回 `code=3`，错误诊断将明确标记 `transport: 'xunlei_page'`；此时才能证明问题不是扩展来源上下文，并基于实际页面请求继续定位。

## 完成标准

- 代码中不存在从 service worker 直接调用迅雷用户或网盘 API 的路径。
- 所有迅雷 API 请求均通过受限页面桥执行，且没有后台直连回退。
- 没有打开迅雷网页时返回 `needs_web_context`，提示准确且可操作。
- 自动化测试覆盖白名单、标签页生命周期、登录检查、刷新、分享、目录和转存路径。
- 完整测试与语法检查通过。
- 在 Edge 中完成登录检查、分享校验和实际转存手工验收后，才可宣称外部问题已修复。
