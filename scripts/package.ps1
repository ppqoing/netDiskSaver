# 发布包只包含插件运行文件；拒绝覆盖已有文件，不清理用户目录。
[CmdletBinding()]
param([string]$DestinationPath)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot # 当前脚本所属项目，不依赖终端位置。
$manifestPath = Join-Path $projectRoot 'manifest.json'
$version = (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $DestinationPath) {
    $DestinationPath = Join-Path $projectRoot ("dist/netdisk-saver-{0}-unified-{1}.zip" -f $version, (Get-Date -Format 'yyyyMMdd-HHmmss'))
}
$artifactPath = [System.IO.Path]::GetFullPath($DestinationPath) # 精确解析输出路径。
if (Test-Path -LiteralPath $artifactPath) { throw "目标已存在，拒绝覆盖：$artifactPath" }
if ([System.IO.Path]::GetExtension($artifactPath) -ne '.zip') { throw '目标必须是 ZIP 文件' }
$runtimeNames = @('manifest.json', 'background.js', 'api', 'content', 'lib', 'options', 'batch', 'workbench', 'dedup') # 始终只有一份清单和后台入口。
$guardFiles = @('guard.js', 'matching.js', 'page-prompt.js', 'confirm/confirm.html', 'confirm/confirm.css', 'confirm/confirm.js') # 独立插件只复用运行文件，不打包其清单、测试和旧发行包。
$runtimePaths = @($runtimeNames | ForEach-Object { Join-Path $projectRoot $_ })
foreach ($runtimePath in ($runtimePaths + @($guardFiles | ForEach-Object { Join-Path $projectRoot "edge-tab-guard/$_" }))) {
    if (-not (Test-Path -LiteralPath $runtimePath)) { throw "缺少运行文件：$runtimePath" }
}
$artifactParent = Split-Path -Parent $artifactPath
if (-not (Test-Path -LiteralPath $artifactParent)) { New-Item -ItemType Directory -Path $artifactParent | Out-Null }
Compress-Archive -LiteralPath $runtimePaths -DestinationPath $artifactPath -CompressionLevel Optimal
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($artifactPath, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    foreach ($name in $guardFiles) {
        $entry = "edge-tab-guard/$name"
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $projectRoot $entry), $entry) | Out-Null
    }
} finally { $zip.Dispose() }
$hashAlgorithm = [System.Security.Cryptography.SHA256]::Create() # 不依赖额外 PowerShell 模块。
$artifactStream = [System.IO.File]::OpenRead($artifactPath)
try { $hash = [System.BitConverter]::ToString($hashAlgorithm.ComputeHash($artifactStream)).Replace('-', '') }
finally { $artifactStream.Dispose(); $hashAlgorithm.Dispose() }
Write-Output "发布包：$artifactPath"
Write-Output "SHA256：$hash"
