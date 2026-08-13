# 网盘快存（Edge 浏览器扩展）

快捷键唤出悬浮保存面板，批量校验百度/夸克/PikPak 网盘分享链接，全部有效后一键转存到自己网盘的 `根目录/日期/资源名` 目录；其他类型链接与提取码、资源密码、来源页面网址追加到本地文件。

## 功能

- 页面内快捷键（默认 `Alt+Q`，可配置）唤出/收起保存面板
- 面板固定在页面右侧中间（`position: fixed`），不随页面滚动移动；收起后缩为「快存」小标签
- 链接与提取码分栏填写，避免粘贴格式干扰；粘贴含提取码的文本（`?pwd=xxxx` 或「提取码：xxxx」）时自动分离到提取码框，一次粘贴多条链接自动拆行
- 「提取本页链接」按钮：一键扫描当前页面，自动填充网盘链接与提取码；命中论坛帖子正文区域（Discuz `postmessage_*` / `.t_f`）时只扫描正文且只取可见文本，避开侧栏、广告、隐藏内容干扰，未命中时自动退回整页扫描；超链接为跳转包装（URL 编码 / base64）时自动还原真实网盘地址；提取码按就近行匹配且不会串到相邻链接，重复链接自动去重；页面中的解压码/资源密码顺带填入「资源密码」
- 自动识别链接类型：百度/夸克/PikPak 走转存流程；其他链接在独立区域粘贴（**不解析，原样保存**），仅写入本地文件
- 日期目录可在面板中用日期组件快捷选择（默认当天）
- 「保存到网盘」：先逐条校验，全部有效才转存；转存成功的链接自动写入映射文件
- 「仅写入本地」：网盘链接写入**映射文件**（含提取码字段），其他链接写入**其他链接文件**（无提取码字段），两个文件相互独立
- 配置页：录制快捷键、设置保存根目录、账号登录、打开查看本地文件；点击工具栏图标直达配置页

## 安装

1. 打开 `edge://extensions/`，开启「开发人员模式」
2. 点「加载解压缩的扩展」，选择本目录（`netdisk-saver`）
3. 点击工具栏的扩展图标打开配置页

## 使用

1. 配置页完成各平台登录：
   - **百度/夸克**：点「打开登录页」，在网页版完成登录（扩展通过浏览器 Cookie 调网页版接口）
   - **PikPak**：点「打开登录页」，在 mypikpak.com 网页版登录；扩展会同步同一会话的成对 access/refresh token、独立设备信息及 captcha 信息，并保存服务端轮换后的 refresh token
   - 如果 PikPak 登录状态异常，可点「清除扩展登录态」后重新网页登录；该操作只删除扩展内的快照，不会清除网页 Cookie 或 localStorage
2. 任意网页中按 `Alt+Q`（或点右侧「快存」标签）打开面板
3. 首次使用先分别「选择」或「新建」映射文件、其他链接文件
4. 点「提取本页链接」自动扫描填充（或手动粘贴链接，提取码自动分离）→ 选日期/填资源名（可留空，校验后自动取分享标题）→「保存到网盘」
5. 转存目标：`根目录/所选日期/资源名`（根目录在配置页修改，默认 `/网盘快存`）

## 本地文件格式

纯文本，每行一条记录。

映射文件（网盘链接，含提取码字段）：

```
2026-07-19 14:30:05 | 资源名 | https://pan.baidu.com/s/1abc | 提取码:abcd | 密码:xyz | 页面:https://来源网址
```

其他链接文件（无提取码字段）：

```
2026-07-19 14:30:05 | 资源名 | https://example.com/page | 密码:xyz | 页面:https://来源网址
```

无提取码/密码时对应字段为 `-`。文件句柄按站点记住（存在各站点的 IndexedDB 中），同一磁盘文件可在不同站点重复选择。

## 目录结构

```
manifest.json          MV3 清单
background.js          消息路由 + 请求头改写规则（DNR）
api/baidu.js           百度网盘网页版内部接口（verify/list/create/transfer）
api/quark.js           夸克网盘网页版内部接口（token/detail/file/save/task）
api/pikpak.js          PikPak 接口（OAuth2 token 刷新、share/detail/share:batch_save）
lib/parser.js          链接/提取码解析、页面文本批量提取、快捷键匹配、日期格式化
lib/auth-session.js    PikPak 网页登录态候选分组、JWT 选择、快照合并与来源校验
lib/filestore.js       File System Access API + IndexedDB 句柄持久化（两个文件独立句柄）
lib/md5.js             MD5 实现（blueimp，MIT 许可），PikPak captcha 签名用
content/content.js     入口：加载配置、快捷键监听
content/panel.js/.html/.css   悬浮面板（Shadow DOM 隔离样式）
content/token-sync.js  从 mypikpak.com 页面 localStorage 同步登录态
options/               配置页
tests/                 node:test 单元测试（npm test）
```

## 已知限制与待实测项（重要）

以下均依赖非官方接口，首次真实使用前请逐条验证：

1. **接口稳定性**：各家网盘的网页版/客户端接口均无官方承诺，改版可能导致失效；报错信息会显示原始 errno/code。
2. **Cookie 携带**：后台请求通过 `credentials: 'include'` 携带 Cookie；夸克登录 Cookie 在 `.quark.cn` 域下，若 `drive.quark.cn` 请求 401，可尝试把 `api/quark.js` 的 `BASE` 改为 `https://drive-pc.quark.cn`。
3. **百度 errno / 夸克任务状态**：errno 含义、转存任务 `status === 2` 为完成等语义来自公开抓包资料（参考 quark-auto-save），需真实账号确认。
4. **File System Access API**：面板在 content script 中调用 `showOpenFilePicker/showSaveFilePicker`，Chromium 顶层框架下可用；若个别站点异常，请换站点重试。
5. **夸克分享列表**：仅取首页 100 条，超出不分页。
6. content script 无法注入 `edge://`、应用商店等受限页面，这些页面上快捷键不可用。
7. **请求头改写**：百度接口要求 `Referer` 头（缺失时 verify 返回 errno=2）、夸克接口拒绝扩展的 `Origin` 头（返回 Invalid CORS request）。扩展通过 declarativeNetRequest 会话规则自动改写这两个头，仅作用于扩展自身发起的请求，不影响正常浏览。
8. **PikPak 登录态**：token 来自 mypikpak.com 网页版 localStorage 的自动同步（每 5 秒检查一次）；服务端轮换的 refresh token 会原子保存。PikPak 为境外服务，部分地区需要代理才能访问 `*.mypikpak.com`。
9. **迅雷网盘**：已停止支持——其网页 captcha 需要混淆 JS 签名（无法复刻）、设备码确认页已被迅雷下线、账号密码登录亦无法稳定通过。迅雷链接请粘贴到面板「其他链接」区域，仅记录到本地文件。
