# 打包可直接在 Edge 加载的运行文件；不复制第三方库或测试资料。
$ErrorActionPreference = 'Stop'

# 插件根目录固定相对于脚本位置，避免从其它目录运行时选错文件。
$pluginRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
# 版本读取自扩展清单，确保安装包名称与实际插件版本一致。
$extensionManifest = Get-Content -LiteralPath (Join-Path $pluginRoot 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
# 输出目录只存放本插件生成的交付文件。
$outputDirectory = Join-Path $pluginRoot 'dist'
New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
# 白名单限定发布内容，防止把临时配置或父项目文件带入安装包。
$runtimeFiles = @('manifest.json', 'background.js', 'guard.js', 'matching.js', 'page-prompt.js', 'about.html', 'confirm', 'README.md') |
    ForEach-Object { Join-Path $pluginRoot $_ }
# 固定版本的重复打包覆盖同一安装包，不删除其它目录内容。
$archivePath = Join-Path $outputDirectory ('edge-tab-guard-v{0}.zip' -f $extensionManifest.version)
Compress-Archive -LiteralPath $runtimeFiles -DestinationPath $archivePath -Force
Get-Item -LiteralPath $archivePath | Select-Object FullName, Length
