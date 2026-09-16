# 网盘快存

当前版本：`1.0.0`

网盘快存是一款基于 Manifest V3 的 Chromium 浏览器扩展，用于从网页中提取百度网盘、夸克网盘、PikPak 和迅雷分享链接。百度、夸克和 PikPak 链接可批量校验并转存到自己的网盘；四个平台的链接、提取码、资源密码和来源页面均可记录到本地文件。

## 项目介绍

### 支持环境

- Microsoft Edge
- Google Chrome 101 或更高版本
- 其他支持 Manifest V3 和 File System Access API 的 Chromium 浏览器

### 主要功能

- 默认按 `Alt+Q` 唤出页面右侧悬浮面板，快捷键可在配置页修改。
- 从当前页面提取网盘链接和提取码，支持普通链接、URL 编码跳转链接及部分 Base64 包装链接。
- 自动识别百度网盘、夸克网盘、PikPak 和迅雷链接；过滤论坛隐藏干扰字符，重复链接自动去重，提取码按相邻内容匹配。
- 批量校验分享链接，全部有效后再执行转存。
- 按 `根目录/日期/资源名` 创建目标目录，默认根目录为 `/网盘快存`。
- 将网盘链接与其他链接分别追加到两个本地文本文件。
- 记录分享链接、提取码、资源密码、资源名称、保存时间和来源页面。

### 登录方式

- **百度网盘、夸克网盘**：使用当前浏览器中的网页登录 Cookie 调用网页版接口。
- **PikPak**：从 `mypikpak.com` 网页登录状态同步访问令牌、刷新令牌、设备信息和验证码状态。

登录状态只保存在浏览器扩展存储中。清除 PikPak 扩展登录态不会删除网页 Cookie 或网页 localStorage。

### 重要说明

- 本项目调用各网盘的非官方网页接口，接口调整后可能需要更新扩展。
- PikPak 在部分地区需要代理才能访问相关服务。
- 扩展无法注入 `edge://`、`chrome://`、浏览器应用商店等受限页面。
- 本地文件读写依赖 File System Access API；文件授权按网站保存在该网站的 IndexedDB 中。
- 夸克分享文件列表当前只读取首页最多 100 条。
- 迅雷链接支持自动识别提取码并写入映射文件，但暂不支持在线校验或自动转存。

## 使用说明

### 安装发布包

1. 下载 `netdisk-saver-1.0.0.zip` 并解压到固定目录。
2. 在 Edge 打开 `edge://extensions/`，或在 Chrome 打开 `chrome://extensions/`。
3. 开启“开发人员模式”。
4. 点击“加载解压缩的扩展”，选择解压后直接包含 `manifest.json` 的目录。
5. 建议将“网盘快存”固定到浏览器工具栏。

不要直接选择 ZIP 文件。通过开发人员模式安装后，请保留解压目录；删除或移动该目录会导致扩展无法继续加载。

### 从源码加载

克隆项目后，在扩展管理页选择“加载解压缩的扩展”，直接选择项目根目录即可：

```powershell
git clone https://github.com/ppqoing/netDiskSaver.git
cd netDiskSaver
```

### 在 Chrome 中本地安装

1. 在 Chrome 地址栏打开 `chrome://extensions/`。
2. 打开页面右上角的“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择包含 `manifest.json` 的项目根目录或发布包解压目录。
5. 安装完成后，可在扩展详情页确认版本为 `1.0.0`，并将扩展固定到工具栏。

从源码更新后，回到 `chrome://extensions/`，点击扩展卡片上的“重新加载”即可应用改动。Chrome 不支持从本地直接安装 ZIP，必须先解压。

### 初始配置

1. 点击浏览器工具栏中的扩展图标，进入配置页。
2. 设置唤出面板的快捷键，默认值为 `Alt+Q`。
3. 设置网盘保存根目录，默认值为 `/网盘快存`。
4. 分别完成所需平台的网页登录：
   - 百度网盘和夸克网盘：点击“打开登录页”，在打开的网页中完成登录。
   - PikPak：在 `mypikpak.com` 完成登录并保留页面片刻，等待扩展同步登录状态。
5. 点击“刷新登录状态”确认账号可用。

PikPak 登录状态异常时，可以先点击“清除扩展登录态”，再重新打开 PikPak 网页登录。

### 转存资源

1. 在普通网页按 `Alt+Q`，或点击页面右侧的“快存”标签打开面板。
2. 点击“提取本页链接”，也可以手动粘贴一个或多个分享链接。
3. 检查自动识别的网盘类型和提取码，必要时补充资源密码。
4. 选择保存日期并填写资源名；资源名留空时，扩展会在校验后尝试使用分享标题。
5. 首次使用时，分别选择或新建“映射文件”和“其他链接文件”。
6. 点击“保存到网盘”。扩展会先校验全部网盘链接，全部有效后再执行转存。

如果只需要保存链接记录，不需要转存，可以点击“仅写入本地”。

### 本地记录格式

两个记录文件均为纯文本，每行一条记录。

映射文件用于保存网盘链接：

```text
2026-08-13 14:30:05 | 资源名 | https://pan.baidu.com/s/1abc | 提取码:abcd | 密码:xyz | 页面:https://来源网址
```

其他链接文件不包含提取码字段：

```text
2026-08-13 14:30:05 | 资源名 | https://example.com/page | 密码:xyz | 页面:https://来源网址
```

没有提取码或密码时，对应字段使用 `-`。

### 常见问题

#### 快捷键没有反应

确认当前页面不是浏览器内部页面或应用商店页面，并检查配置页中的快捷键是否与其他扩展冲突。

#### 百度或夸克显示未登录

在同一个浏览器配置文件中重新登录对应网盘网页，然后返回配置页刷新登录状态。

#### PikPak 登录状态无法同步

保持 `mypikpak.com` 登录页面打开数秒。如果仍然失败，清除扩展中的 PikPak 登录态后重新登录。

#### 本地文件无法写入

换到普通 HTTPS 页面重新选择文件，并确认浏览器仍拥有该文件的读写权限。

## 构建说明

### 环境要求

- Node.js 18 或更高版本
- PowerShell 5.1 或更高版本
- Google Chrome 101 或更高版本，用于真实浏览器冒烟测试
- Windows、macOS 或 Linux；下面的发布包命令使用 PowerShell

扩展本身没有运行时 npm 依赖，不需要编译或生成前端资源。首次运行自动测试前安装开发依赖：

```powershell
npm install
```

### 运行测试

在项目根目录执行：

```powershell
npm run test:unit
npm run test:chrome
npm test
```

- `npm run test:unit`：运行 Node.js 单元测试，覆盖清单文件、链接解析、消息路由和 PikPak 登录流程。
- `npm run test:chrome`：自动启动本机 Chrome，验证扩展加载、后台规则、配置页、内容脚本和 `Alt+Q` 面板。
- `npm test`：依次运行上述两层测试。

Chrome 冒烟测试使用临时浏览器配置和本机回环页面，不会登录真实网盘，也不会读取日常 Chrome 配置中的 Cookie。测试会自动查找常见 Chrome 安装路径；如果未找到，请直接复制并执行：

```powershell
$env:CHROME_BIN = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run test:chrome
```

### 生成发布包

在项目根目录复制并执行以下 PowerShell 命令：

```powershell
$version = (Get-Content -Raw manifest.json | ConvertFrom-Json).version
$artifact = "dist/netdisk-saver-$version.zip"
New-Item -ItemType Directory -Force -Path dist | Out-Null
Compress-Archive `
  -LiteralPath @('manifest.json', 'background.js', 'api', 'content', 'lib', 'options') `
  -DestinationPath $artifact `
  -CompressionLevel Optimal `
  -Force
Write-Host "发布包：$artifact"
```

版本号从 `manifest.json` 自动读取。版本为 `1.0.0` 时，生成的文件为：

```text
dist/netdisk-saver-1.0.0.zip
```

发布包只包含扩展运行所需内容：

```text
manifest.json
background.js
api/
content/
lib/
options/
```

ZIP 根目录必须直接包含 `manifest.json`，不要把整个项目的外层目录一起压入 ZIP。测试、设计文档、Git 元数据和已有发布包不应包含在发布包中。

### 校验发布包

可以使用以下命令查看包内文件：

```powershell
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead('dist/netdisk-saver-1.0.0.zip')
try {
  $archive.Entries | Select-Object FullName, Length
} finally {
  $archive.Dispose()
}
```

提交或发布前，应确认测试全部通过、ZIP 根目录存在 `manifest.json`，且清单中的版本号与文件名一致。
