$studioRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$studioRuntime = Join-Path $studioRoot '.runtime'
$studioBun = Join-Path $studioRuntime 'bun-windows-x64-baseline'
$studioNode = Join-Path $studioRuntime 'node-v24.22.3-win-x64'

if (-not (Test-Path -LiteralPath (Join-Path $studioBun 'bun.exe') -PathType Leaf)) {
    throw 'Bun 1.4.4 is missing from .runtime/bun-windows-x64-baseline.'
}
if (-not (Test-Path -LiteralPath (Join-Path $studioNode 'node.exe') -PathType Leaf)) {
    throw 'Node.js 24.22.3 is missing from .runtime/node-v24.22.3-win-x64.'
}

$studioBunx = Join-Path $studioBun 'bunx.exe'
if (-not (Test-Path -LiteralPath $studioBunx -PathType Leaf)) {
    Copy-Item -LiteralPath (Join-Path $studioBun 'bun.exe') -Destination $studioBunx
}

$env:Path = "$studioBun;$studioNode;$env:Path"
$env:BUN_INSTALL = Join-Path $studioRuntime 'bun-install'
$env:BUN_INSTALL_CACHE_DIR = Join-Path $studioRuntime 'bun-cache'
$env:BUN_RUNTIME_TRANSPILER_CACHE_PATH = Join-Path $studioRuntime 'bun-transpiler-cache'
$env:DO_NOT_TRACK = '1'
$env:ELECTRON_CACHE = Join-Path $studioRuntime 'electron-cache'
$env:ELECTRON_BUILDER_CACHE = Join-Path $studioRuntime 'electron-builder-cache'
$env:npm_config_cache = Join-Path $studioRuntime 'npm-cache'
$env:npm_config_devdir = Join-Path $studioRuntime 'node-gyp-cache'
$env:TEMP = Join-Path $studioRuntime 'temp'
$env:TMP = $env:TEMP
New-Item -Force -ItemType Directory -Path $env:TEMP | Out-Null
