# README 重构实施计划

> **供执行代理使用：** 必须使用 `superpowers:executing-plans` 按步骤执行本计划。

**目标：** 将 README 重组为项目介绍、使用说明、构建说明三个核心部分，并提供可直接执行的 PowerShell 发布打包命令。

**实现方式：** 只修改 `README.md`，保留现有项目事实，压缩重复实现细节。使用标题检查、完整测试和实际打包验证确保文档与项目一致。

**技术栈：** Markdown、Node.js `node:test`、PowerShell `Compress-Archive`、Manifest V3。

## 全局约束

- 文档使用简体中文。
- 当前扩展版本为 `1.0.0`。
- 打包命令必须从 `manifest.json` 自动读取版本。
- ZIP 根目录必须直接包含 `manifest.json`。
- 发布包只包含 `manifest.json`、`background.js`、`api/`、`content/`、`lib/` 和 `options/`。

---

### 任务 1：重构 README 并验证构建说明

**文件：**

- 修改：`README.md`
- 参考：`manifest.json`
- 参考：`package.json`

**接口：**

- 输入：当前项目功能、安装流程、登录方式、限制与运行时文件集合。
- 输出：包含 `## 项目介绍`、`## 使用说明`、`## 构建说明` 的中文 README。

- [ ] **步骤 1：运行结构检查并确认当前文档不满足新结构**

```powershell
$readme = Get-Content -Raw README.md
$required = @('## 项目介绍', '## 使用说明', '## 构建说明')
$missing = @($required | Where-Object { -not $readme.Contains($_) })
if ($missing.Count -eq 0) { throw '现有 README 已包含目标结构，检查没有形成有效基线。' }
$missing
```

预期：输出缺少的目标标题。

- [ ] **步骤 2：改写 README**

将内容整理为以下结构：

```text
# 网盘快存
版本与一句话介绍
## 项目介绍
支持平台、核心功能、保存规则、关键限制
## 使用说明
安装、登录配置、转存步骤、本地记录、常见问题
## 构建说明
环境要求、运行测试、PowerShell 打包、产物结构、校验方式
```

构建说明中加入以下可复制命令：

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

- [ ] **步骤 3：验证 README 结构**

```powershell
$readme = Get-Content -Raw README.md
$required = @('## 项目介绍', '## 使用说明', '## 构建说明')
$missing = @($required | Where-Object { -not $readme.Contains($_) })
if ($missing.Count -gt 0) { throw "README 缺少章节：$($missing -join ', ')" }
```

预期：命令成功退出且无输出。

- [ ] **步骤 4：运行完整测试**

```powershell
npm test
```

预期：全部测试通过。

- [ ] **步骤 5：执行 README 中的打包命令**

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

预期：生成 `dist/netdisk-saver-1.0.0.zip`。

- [ ] **步骤 6：校验发布包**

```powershell
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead('dist/netdisk-saver-1.0.0.zip')
try {
  $manifestEntry = $archive.GetEntry('manifest.json')
  if ($null -eq $manifestEntry) { throw 'ZIP 根目录缺少 manifest.json。' }
  $reader = [System.IO.StreamReader]::new($manifestEntry.Open())
  try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
  if ($manifest.version -ne '1.0.0') { throw "包内版本错误：$($manifest.version)" }
} finally {
  $archive.Dispose()
}
```

预期：命令成功退出且无输出。

- [ ] **步骤 7：检查并提交文档**

```powershell
git diff --check
git add README.md docs/superpowers/plans/2026-08-13-readme-restructure.md
git commit -m "docs: restructure README"
```
