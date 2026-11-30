param(
    [switch]$Installer,
    [switch]$SkipArchive,
    [ValidatePattern('^[a-z0-9][a-z0-9-]{0,63}$')]
    [string]$OutputName
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')
$env:OPENCODE_VERSION = '2.4.2'
$env:OPENCODE_CHANNEL = 'latest'
$env:OPENCODE_TARGET = 'windows-x64'
$env:STUDIO_ELECTRON_DIST = Join-Path $studioRuntime 'electron-44.9.1'
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
$env:ELECTRON_BUILDER_CACHE = Join-Path $studioRuntime 'electron-builder-cache'

$defaultOutput = if ($Installer) { 'studio-installer' } else { 'studio-package' }
$packageRoot = Join-Path $studioRuntime $(if ($OutputName) { $OutputName } else { $defaultOutput })
$env:STUDIO_PACKAGE_OUTPUT = $packageRoot
$desktop = Join-Path $studioRoot 'opencode-2.4.2/packages/desktop'
if (-not (Test-Path -LiteralPath (Join-Path $env:STUDIO_ELECTRON_DIST 'electron.exe') -PathType Leaf)) {
    throw 'The verified local Electron distribution is missing.'
}
if (-not (Test-Path -LiteralPath (Join-Path $desktop 'resources/studio-sandbox.exe') -PathType Leaf)) {
    throw 'Build Studio with scripts/build-studio.ps1 before packaging.'
}

Push-Location -LiteralPath $desktop
try {
    $builder = (Resolve-Path 'node_modules/electron-builder/out/cli/cli.js').Path
    $target = if ($Installer) { 'nsis' } else { 'dir' }
    node $builder --win $target --x64 --publish never --config electron-builder.studio.ts
    if ($LASTEXITCODE -ne 0) { throw "Studio packaging failed ($LASTEXITCODE)." }
} finally { Pop-Location }

$unpacked = Join-Path $packageRoot 'win-unpacked'
if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'OpenCode Studio.exe') -PathType Leaf)) {
    throw 'The standalone Studio executable is missing.'
}
if (Test-Path -LiteralPath (Join-Path $unpacked 'resources/app-update.yml')) {
    throw 'The package unexpectedly contains an update feed.'
}
if ($Installer) {
    Get-FileHash -LiteralPath (Join-Path $packageRoot 'OpenCode-Studio-Setup-2.4.2-x64.exe') -Algorithm SHA256
    return
}

New-Item -ItemType File -Path (Join-Path $unpacked '.studio-portable') -Force | Out-Null
if (-not $SkipArchive) {
    $archive = Join-Path $packageRoot 'OpenCode-Studio-Portable-2.4.2-x64.zip'
    tar.exe -a -cf $archive -C $packageRoot --exclude 'win-unpacked/OpenCodeStudioData' win-unpacked
    if ($LASTEXITCODE -ne 0) { throw "Creating the portable archive failed ($LASTEXITCODE)." }
    Get-FileHash -LiteralPath $archive -Algorithm SHA256
}
