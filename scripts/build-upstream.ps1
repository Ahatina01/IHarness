$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')

$env:OPENCODE_VERSION = '2.4.2'
$env:OPENCODE_CHANNEL = 'latest'
$env:NODE_OPTIONS = '--max-old-space-size=4096'
[Environment]::SetEnvironmentVariable('VITE_SENTRY_DSN', $null, 'Process')
[Environment]::SetEnvironmentVariable('SENTRY_AUTH_TOKEN', $null, 'Process')

$source = Join-Path $studioRoot 'opencode-2.4.2'
$compiler = Join-Path $PSScriptRoot 'compile-with-local-bun.ts'
Push-Location -LiteralPath (Join-Path $source 'packages/cli')
try {
    $env:OPENCODE_TARGET = 'windows-x64-baseline'
    bun "--preload=$compiler" ./script/build.ts --skip-install
    if ($LASTEXITCODE -ne 0) { throw "OpenCode CLI build failed ($LASTEXITCODE)." }
} finally {
    Pop-Location
}

Push-Location -LiteralPath (Join-Path $source 'packages/desktop')
try {
    $env:OPENCODE_TARGET = 'windows-x64'
    bun run build
    if ($LASTEXITCODE -ne 0) { throw "OpenCode Desktop build failed ($LASTEXITCODE)." }
} finally {
    Pop-Location
}
