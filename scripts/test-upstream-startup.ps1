param(
    [switch]$Desktop
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')

$source = Join-Path $studioRoot 'opencode-2.4.2'
$cli = Join-Path $source 'packages/cli/dist/cli-windows-x64-baseline/bin/opencode.exe'
$desktopPackage = Join-Path $source 'packages/desktop'
$profile = Join-Path $studioRuntime ('upstream-smoke-' + [guid]::NewGuid().ToString('N'))

foreach ($directory in @('home', 'desktop', 'roaming', 'local', 'config', 'data', 'state', 'cache', 'temp')) {
    New-Item -ItemType Directory -Path (Join-Path $profile $directory) -Force | Out-Null
}

Get-ChildItem Env: | Where-Object Name -Match '^(OPENCODE_|VITE_|OTEL_|SENTRY_)|(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$' | ForEach-Object {
    [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process')
}
$env:APPDATA = Join-Path $profile 'roaming'
$env:LOCALAPPDATA = Join-Path $profile 'local'
$env:USERPROFILE = Join-Path $profile 'home'
$env:XDG_DATA_HOME = Join-Path $profile 'data'
$env:XDG_CONFIG_HOME = Join-Path $profile 'config'
$env:XDG_STATE_HOME = Join-Path $profile 'state'
$env:XDG_CACHE_HOME = Join-Path $profile 'cache'
$env:TEMP = Join-Path $profile 'temp'
$env:TMP = $env:TEMP
$env:OPENCODE_TEST_HOME = Join-Path $profile 'home'
$env:OPENCODE_CONFIG_DIR = Join-Path $profile 'config'
$env:OPENCODE_DB = Join-Path $profile 'data/opencode.db'
$env:OPENCODE_DISABLE_PROJECT_CONFIG = '1'
$env:OPENCODE_DISABLE_CLAUDE_CODE = '1'
$env:OPENCODE_DISABLE_MODELS_FETCH = '1'
$env:OPENCODE_DISABLE_EMBEDDED_WEB_UI = 'true'

if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) {
    throw 'Build the upstream Windows x64 baseline CLI before running this smoke test.'
}
$version = & $cli --version | Select-Object -Last 1
if ($LASTEXITCODE -ne 0 -or $version -notmatch '(?:^| v)2\.4\.2$') {
    throw 'The compiled baseline CLI must report version 2.4.2.'
}

$engine = $null
$window = $null
try {
    $engine = Start-Process -FilePath $cli -ArgumentList 'serve', '--service', '--hostname', '127.0.0.1', '--port', '0' `
        -WorkingDirectory $profile -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $profile 'cli.stdout.log') `
        -RedirectStandardError (Join-Path $profile 'cli.stderr.log')
    $serviceFile = Join-Path $profile 'state/opencode/service.json'
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    $health = $null
    while (-not $engine.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        if (Test-Path -LiteralPath $serviceFile -PathType Leaf) {
            $registration = Get-Content -LiteralPath $serviceFile -Raw | ConvertFrom-Json
            $endpoint = [uri]$registration.url
            if ($registration.pid -ne $engine.Id -or $endpoint.Host -ne '127.0.0.1' -or -not $registration.password) {
                throw 'The service registration does not identify the isolated authenticated engine.'
            }
            $authorization = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('opencode:' + $registration.password))
            $info = Invoke-RestMethod -Uri ([uri]::new($endpoint, '/api/info')) `
                -Headers @{ Authorization = "Basic $authorization" } -SkipHttpErrorCheck -StatusCodeVariable code -TimeoutSec 5
            if ($code -eq 200) { $health = $info; break }
        }
        Start-Sleep -Milliseconds 300
    }
    if (-not $health -or $health.version -ne '2.4.2' -or $health.pid -ne $engine.Id) {
        throw "The isolated CLI did not become ready. Logs are under $profile."
    }
    Write-Output "OpenCode $($health.version) answered its authenticated API in $profile."

    if ($Desktop) {
        $electron = Join-Path $studioRuntime 'electron-44.9.1/electron.exe'
        if (-not (Test-Path -LiteralPath $electron -PathType Leaf)) {
            Push-Location -LiteralPath $desktopPackage
            try {
                $electron = node -p "require('electron')"
                if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) {
                    throw 'The upstream Electron binary is missing.'
                }
            } finally { Pop-Location }
        }

        if (-not (Test-Path -LiteralPath (Join-Path $desktopPackage 'out/main/index.js') -PathType Leaf)) {
            throw 'Build the upstream Desktop before running its startup test.'
        }
        $env:OPENCODE_DESKTOP_TEST_ROOT = $profile
        $env:OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION = '1'
        $env:OPENCODE_DESKTOP_REUSE_SERVER = '1'
        $env:OPENCODE_DESKTOP_REUSE_SERVICE_FILE = $serviceFile
        Set-Content -LiteralPath (Join-Path $profile 'desktop/opencode.settings') -Value '{"firstLaunchOnboardingComplete":true}'

        $window = Start-Process -FilePath $electron -ArgumentList '.' -WorkingDirectory $desktopPackage `
            -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $profile 'desktop.stdout.log') `
            -RedirectStandardError (Join-Path $profile 'desktop.stderr.log')
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        $ready = $false
        while (-not $window.HasExited -and [DateTime]::UtcNow -lt $deadline) {
            $lines = @(Get-ChildItem -LiteralPath (Join-Path $profile 'desktop') -Filter main.log -Recurse |
                ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 180 })
            if (($lines -match 'main window visible') -and ($lines -match 'v2 CLI background service ready')) {
                $ready = $true
                break
            }
            Start-Sleep -Milliseconds 300
        }
        if (-not $ready -or $window.HasExited) { throw "Desktop did not become ready. Logs are under $profile." }
        Write-Output 'The Electron window and its connection to the local service reached ready state.'
    }
} finally {
    foreach ($process in @($window, $engine)) {
        if ($null -ne $process -and -not $process.HasExited) {
            $process.Kill($true)
            $process.WaitForExit(5000) | Out-Null
        }
    }
}
