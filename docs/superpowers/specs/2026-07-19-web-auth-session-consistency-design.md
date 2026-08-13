# 迅雷与 PikPak 网页登录态一致性设计

## 背景

Edge 扩展在用户重新加载扩展并重新完成迅雷、PikPak 网页登录后，仍稳定出现以下错误：

- 迅雷：`安卓头:captcha 初始化失败 code=3 | 网页头:captcha 初始化失败 code=3`
- PikPak：`刷新 PikPak token 失败 code=7`

当前实现会递归扫描整个 `localStorage`，然后分别选取第一个 access token、refresh token、device ID 和 captcha token。这些字段可能来自不同顶层存储项、不同 SDK 或不同会话。后台随后又会把网页签发的迅雷 token 与安卓 captcha 身份混用，并在业务请求之前强制初始化 captcha。

迅雷错误中的“安卓头/网页头”不是两条独立失败路径：二者都在构建业务请求头之前进入同一个安卓 `captcha/init`，因此错误尚不能证明 access token 无效。PikPak 则已经进入 refresh-token 请求；全新网页登录仍返回 `code=7`，说明必须验证同步到后台的 access/refresh 配对及其客户端身份，不能继续把问题归因于旧缓存。

## 目标

1. 迅雷与 PikPak 只使用官方网页产生的登录态，不恢复扫码登录。
2. 同步到后台的 access token、refresh token、设备信息、captcha token 和客户端身份必须来自同一个可验证的网页会话。
3. 迅雷网页 token 不再与安卓 captcha、安卓设备 ID 或安卓请求头混用。
4. PikPak access token 过期时，使用与该 token 同一客户端身份的 refresh token 刷新，并原子保存服务端返回的轮换 token。
5. 登录失败时明确区分“未同步登录态”“access token 过期”“refresh token 失效”“需要网页验证”和“客户端身份不匹配”。
6. 诊断信息不得包含完整 access token、refresh token、captcha token 或可复用凭证。

## 非目标

- 不恢复迅雷设备码或二维码登录。
- 不在扩展配置页收集、保存迅雷或 PikPak 的用户名和密码。
- 不把所有网盘 API 请求迁移到网页主世界代发。
- 不重构百度、夸克或本地文件保存功能。
- 不承诺绕过服务端人机验证；需要验证时必须引导用户使用官方网页。

## 方案选择

采用“网页登录态一致性改造”。不选择仅补请求头的最小补丁，因为它无法解决跨存储项拼接 token 的根因；也不选择网页代发全部请求，因为主世界注入、页面生命周期和安全边界明显扩大。

当前 OpenList Thunder 实现会在 captcha 请求中保持同一套 client/device 身份；PikPak 实现会按平台选择 client 配置，并在刷新成功后保存新的 refresh token。项目以这些行为作为对照，但不直接复制其登录方式或引入账号密码登录：

- `https://raw.githubusercontent.com/OpenListTeam/OpenList/main/drivers/thunder/util.go`
- `https://raw.githubusercontent.com/OpenListTeam/OpenList/main/drivers/pikpak/driver.go`
- `https://raw.githubusercontent.com/OpenListTeam/OpenList/main/drivers/pikpak/util.go`

## 架构

鉴权流程拆分为三个边界清晰的单元：

1. `lib/auth-session.js`：纯函数模块，负责解析存储候选、解码 JWT 元数据、选择同一会话的凭证组和生成脱敏诊断信息。
2. `content/token-sync.js`：只负责读取官方网页存储、调用候选选择器并把一个完整的 `AuthSnapshot` 发给后台。
3. `api/xunlei.js` 与 `api/pikpak.js`：分别保存平台快照、执行平台请求、处理刷新和将服务端错误映射为可操作的用户提示。

后台路由只接受来自与平台匹配的官方网页 content script 的同步消息。`sender.url` 必须满足：

- 迅雷：`https://pan.xunlei.com/*`
- PikPak：`https://mypikpak.com/*`

## AuthSnapshot 数据模型

同步消息使用版本化快照：

```js
{
  schemaVersion: 2,
  platform: 'xunlei' | 'pikpak',
  accessToken: string,
  refreshToken: string,
  userId: string,
  clientId: string,
  deviceId: string,
  deviceSign: string,
  captchaToken: string,
  accessIssuedAt: number,
  accessExpiresAt: number,
  sourceKey: string,
  capturedAt: number,
  sessionId: string
}
```

约束：

- `accessToken` 必须是结构有效的 JWT，并且 `exp` 晚于当前时间；允许最多 60 秒时钟偏差。
- `accessIssuedAt`、`accessExpiresAt`、`userId` 和可用的 `clientId` 从 JWT 声明读取，不信任同名的任意分析 SDK 字段。
- `sessionId` 只由 `platform + userId + clientId + deviceId + sourceKey` 等稳定、非秘密元数据生成，不包含 token 原文，也不包含会在正常 token 续期时变化的 `accessIssuedAt`。
- `sourceKey` 可用于诊断候选来自哪个 localStorage 顶层项，但不得包含存储值。
- content script 不向控制台输出任何 token；后台错误中最多显示 `sessionId`、到期时间和字段是否存在。

## localStorage 候选选择

候选选择必须保持字段来源边界：

1. 每个可解析为 JSON 的顶层 localStorage 项形成一个独立候选组；允许在该项内部递归查找字段，但不得跨顶层项合并。
2. 只有精确命名为 `access_token`、`refresh_token`、`device_id`、`device_sign` 或 `captcha_token` 的直接顶层键，才可组成一个特殊的 `direct` 候选组。
3. 每个候选组内如有多个 JWT，按“未过期、`exp` 最新、`iat` 最新”的顺序选择。
4. 候选评分依次考虑：有效 access token、同组 refresh token、`sub/user_id` 一致、client ID 一致、设备信息存在、captcha token 存在。
5. 只有一个候选明显胜出时才同步；最高分并列且会产生不同 access/refresh 配对时，返回“检测到多个网页登录态，无法安全选择”，不得猜测。
6. 新快照缺少 refresh token 时，不得用空字符串覆盖同一 `sessionId` 下已有的 refresh token；不同 `sessionId` 到来时必须整体替换旧快照并清除旧 captcha 缓存。

## 后台同步与存储

`background.js` 在处理 `tokenSync` 前校验消息来源域名和 `schemaVersion`，然后调用平台的 `saveAuthSnapshot(snapshot)`。

保存规则：

- 同一 `sessionId` 且 access token 未变化：只更新非空字段和更晚的到期/捕获时间。
- 同一 `sessionId` 但 access token 已变化：替换 access/refresh 及其时间信息；新快照未携带 captcha token 时清除旧 captcha，避免沿用上一枚 access token 对应的失效 captcha。
- 不同 `sessionId`：原子替换完整快照，清除内存 captcha token、旧 `clientMode` 和其他会话派生状态。
- refresh 成功：原子保存响应中的 access token、refresh token、`sub`、签发/过期时间；服务端未返回新 refresh token 时才保留当前值。
- refresh 失败且明确表示凭证无效：清除该平台的 access/refresh token，但保留非秘密诊断字段，供配置页解释原因。

## 迅雷请求设计

迅雷平台只保留网页身份：

- 删除 `checkLogin()` 中的安卓/网页循环探测和 `clientMode` 持久化。
- 删除安卓 captcha 签名回退路径；网页 device ID 不得参与安卓签名。
- `checkLogin()` 首先使用网页 access token 调用 `/drive/v1/about`，不在调用前强制执行 `captcha/init`。
- 请求头统一来自当前网页快照：`Authorization`、`X-Client-ID`、`X-Device-ID` 和可用的 `X-Captcha-Token`。
- 如果 `/about` 不要求 captcha，缺少 captcha token 不影响登录状态检测。
- 业务请求仅在服务端明确返回 captcha 失效/缺失错误后处理 captcha。只有后台已经收到 `capturedAt` 更晚且 captcha token 确实变化的新快照时才重试一次；不得拿刚被服务端拒绝的同一个 token 原样重试。没有更新 token 时返回 `needs_web_verification`，提示打开 `pan.xunlei.com` 完成验证并等待扩展重新同步。
- refresh-token 请求使用当前快照确认的迅雷网页 client ID。只允许项目支持的已知网页 client ID；出现未知 client ID 时拒绝发送 refresh token，并提示更新扩展或重新登录，避免把凭证发给错误客户端。
- 每次业务请求最多执行一次 token refresh 和一次 captcha 重试，防止递归或无限重试。

## PikPak 请求设计

PikPak 使用同一网页会话的凭证组：

- access token 的 `accessExpiresAt` 距当前时间不足 60 秒时，在发送业务请求前主动刷新一次；本地判断尚未到期但服务端仍返回 access-token 过期码时，也只允许刷新一次。
- refresh-token 请求使用快照中的 client ID；缺失时仅在快照来源已验证为 `mypikpak.com` 时使用项目支持的 Web client ID。
- refresh 成功后必须保存新的 access token，并优先保存响应中的新 refresh token，支持 refresh-token rotation。
- `code=7` 不做无条件重试。错误响应需要保留 HTTP 状态、`error`、`error_description` 和脱敏的 `error_details`；随后将当前快照标记为 `refresh_rejected` 并提示重新网页登录。
- `4126` 继续表示登录态失效并清除 token；captcha 错误只刷新 captcha，不得误触发 token refresh。
- captcha 初始化与业务请求必须使用同一快照中的 client ID、device ID、user ID 和 captcha token。初始化失败时不得静默吞掉错误后再把后续 token 错误当作同一个问题。

## 错误模型与配置页文案

平台 API 返回结构化错误：

```js
{
  ok: false,
  reason: 'missing_snapshot' |
    'ambiguous_snapshot' |
    'access_expired' |
    'refresh_rejected' |
    'needs_web_verification' |
    'client_mismatch' |
    'api_error',
  message: string,
  diagnostics: {
    sessionId: string,
    accessExpiresAt: number,
    hasRefreshToken: boolean,
    hasDeviceId: boolean,
    hasCaptchaToken: boolean,
    errorCode: number | string
  }
}
```

配置页根据 `reason` 显示操作建议：

- `missing_snapshot`：打开对应官方网页并完成登录。
- `ambiguous_snapshot`：退出网页中的其他账号或清理该站点数据后重新登录。
- `access_expired` / `refresh_rejected`：重新网页登录。
- `needs_web_verification`：打开官方网页完成人机验证，再刷新登录状态。
- `client_mismatch`：当前网页客户端版本与扩展不兼容，需要更新扩展；不得建议反复重试。

配置页增加“清除该平台登录态”操作，只删除扩展自身 `chrome.storage.local` 中对应平台的快照，不清理浏览器 Cookie、网页 localStorage 或其他平台数据。

## 安全与隐私

- token 只允许从官方匹配域名的 content script 同步。
- 日志、配置页和异常对象不得包含完整 token、refresh token、captcha token、Cookie 或 client secret。
- 不新增用户名、密码输入框。
- “清除该平台登录态”必须是平台级精确删除，不能清空整个扩展存储。
- 未知 client ID 不得与已有 client secret 组合尝试请求。

## 测试设计

新增基于 Node 内置 `node:test` 的测试，不引入第三方测试依赖。

### 候选选择测试

- 同一 localStorage 项内的 access/refresh token 被选为一组。
- 两个顶层项各自包含 token 时不得交叉配对。
- 过期 JWT 被排除，选择 `exp` 最新的有效 JWT。
- 最高分候选并列且配对不同，返回 `ambiguous_snapshot`。
- 同一 session 的空 refresh token 不覆盖已有值。
- 新 session 到来时旧 captcha/device 派生缓存被清除。

### 迅雷 API 测试

- `/about` 在没有 captcha token 时仍会先发送真实检测请求，不调用安卓 captcha 初始化。
- 所有请求只使用网页 client ID 和当前快照 device ID。
- access token 过期时最多刷新一次。
- captcha 错误且收到更新后的同步 token 时最多重试一次，同一个 token 不重试。
- captcha 错误且无同步 token 时返回 `needs_web_verification`。
- 代码和消息中不再出现“安卓头”探测结果。

### PikPak API 测试

- 有效 access token 不触发 refresh。
- access 过期后使用同组 refresh token 和 client ID。
- refresh 响应包含新 refresh token 时覆盖旧值。
- `code=7` 不重试，并返回 `refresh_rejected`。
- captcha 初始化错误与 token refresh 错误分别呈现。

### Edge 手工验收

1. 重新加载扩展，分别清除扩展内迅雷、PikPak 快照。
2. 通过配置页打开官方网页登录，完成登录后等待一次同步。
3. 配置页刷新状态，两平台均显示已登录，且不出现“安卓头”文案。
4. 分别校验一个有效分享链接，并转存到指定目录。
5. 模拟 access token 过期，确认有效 refresh token 可续期且轮换 token 被保存。
6. 模拟 refresh token 被拒绝，确认只提示对应平台重新登录，不影响另一平台。
7. 模拟 captcha 需要验证，确认引导到官方网页且没有无限重试。
8. 检查 service worker 控制台和配置页，确认没有完整凭证泄露。

## 完成标准

- 全新网页登录后，迅雷不再因预先执行安卓 captcha 初始化而返回 `code=3`。
- 全新 PikPak 登录态不会因错误配对 access/refresh token 而立即进入 `code=7`。
- 两个平台能够通过登录检测、分享校验和转存手工验收。
- refresh-token rotation、captcha 验证和失败状态均有确定且有限次数的处理路径。
- 扫码登录相关 UI、路由和实现保持删除状态。
- 所有自动化测试和 JavaScript/manifest 静态检查通过。
