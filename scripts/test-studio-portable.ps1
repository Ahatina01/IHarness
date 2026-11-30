param(
    [ValidatePattern('^[a-z0-9][a-z0-9-]{0,63}$')]
    [string]$PackageName = 'studio-package'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')

$archive = Join-Path $studioRuntime "$PackageName/OpenCode-Studio-Portable-2.4.2-x64.zip"
$scratch = Join-Path $studioRuntime ('Проверка Studio portable-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
tar.exe -xf $archive -C $scratch
if ($LASTEXITCODE -ne 0) { throw 'Could not extract the portable archive.' }

$program = Join-Path $scratch 'win-unpacked'
$profile = Join-Path $program 'OpenCodeStudioData'
$desktop = Join-Path $program 'OpenCode Studio.exe'
$cli = Join-Path $program 'resources/opencode-cli.exe'
if (-not (Test-Path -LiteralPath (Join-Path $program 'resources/studio-sandbox.exe') -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $program 'resources/LICENSE-OpenCode.txt') -PathType Leaf)) {
    throw 'The portable archive is missing the sandbox launcher or the OpenCode license.'
}
if ((Test-Path -LiteralPath $profile) -or (Test-Path -LiteralPath (Join-Path $program 'resources/app-update.yml'))) {
    throw 'The portable archive contains incompatible update metadata or data from a previous run.'
}

Get-ChildItem Env: | Where-Object Name -Match '^(OPENCODE_|VITE_|OTEL_|SENTRY_)|(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$' | ForEach-Object {
    [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process')
}
$env:OPENCODE_DISABLE_MODELS_FETCH = '1'
New-Item -ItemType Directory -Path (Join-Path $profile 'desktop') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $profile 'desktop/opencode.settings') -Value '{"firstLaunchOnboardingComplete":true}'

$window = $null
$engine = $null
try {
    $window = Start-Process -FilePath $desktop -WorkingDirectory $program -WindowStyle Hidden -PassThru
    $service = Join-Path $profile 'state/opencode/service.json'
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $registration = $null
    while (-not $window.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        $lines = @(Get-ChildItem -LiteralPath (Join-Path $profile 'desktop') -Filter main.log -Recurse |
            ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 120 })
        $renderer = Get-ChildItem -LiteralPath (Join-Path $profile 'desktop') -Filter renderer.log -Recurse |
            Select-Object -First 1
        if ((Test-Path -LiteralPath $service -PathType Leaf) -and $renderer -and
            ($lines -match 'v2 CLI background service ready')) {
            $registration = Get-Content -LiteralPath $service -Raw | ConvertFrom-Json
            break
        }
        Start-Sleep -Milliseconds 300
    }
    if (-not $registration -or $window.HasExited) { throw "The Studio window did not start. See $scratch." }
    $engine = Get-Process -Id $registration.pid
    $endpoint = [uri]$registration.url
    if ($engine.Path -ne $cli -or $endpoint.Host -ne '127.0.0.1' -or -not $registration.password) {
        throw 'The bundled engine is not authenticated on the expected loopback address.'
    }
    $info = [uri]::new($endpoint, '/api/info')
    $authorization = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('opencode:' + $registration.password))
    $headers = @{ Authorization = "Basic $authorization" }
    $health = Invoke-RestMethod -Uri $info -Headers $headers -TimeoutSec 10
    if ($health.version -ne '2.4.2' -or $health.pid -ne $engine.Id) { throw 'Unexpected engine version or process.' }
    $anonymous = Invoke-WebRequest -Uri $info -SkipHttpErrorCheck -TimeoutSec 10
    if ($anonymous.StatusCode -ne 401) { throw 'The local API did not reject an unauthenticated request.' }

    $marker = 'studio-dpapi-smoke-' + [guid]::NewGuid().ToString('N')
    $credentials = [uri]::new($endpoint, '/api/credential')
    $payload = @{ integrationID = 'openai'; value = @{ type = 'key'; key = $marker } } | ConvertTo-Json
    $created = Invoke-RestMethod -Uri $credentials -Method Post -Headers $headers -ContentType 'application/json' -Body $payload -TimeoutSec 20
    $listed = Invoke-RestMethod -Uri $credentials -Headers $headers -TimeoutSec 10
    $stored = @($listed.data | Where-Object id -EQ $created.data.id)
    if ($created.data.value.key -ne '' -or $stored.Count -ne 1 -or $stored[0].value.key -ne '') {
        throw 'A credential API response did not redact the synthetic key.'
    }
    $data = Join-Path $profile 'data/opencode'
    if (-not (Test-Path -LiteralPath (Join-Path $data 'opencode.db') -PathType Leaf)) {
        throw 'The portable profile did not contain its own SQLite database.'
    }
    if (-not $window.CloseMainWindow()) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class StudioSmokeWindows {
    private delegate bool WindowCallback(IntPtr window, IntPtr argument);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr argument);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint owner);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int max);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint command, IntPtr wp, IntPtr lp);
    public static bool Close(uint expected) {
        bool sent = false;
        EnumWindows((window, argument) => {
            uint pid;
            if (GetWindowThreadProcessId(window, out pid) == 0 || pid != expected) return true;
            var name = new StringBuilder(128);
            GetClassName(window, name, name.Capacity);
            if (name.ToString().StartsWith("Chrome_WidgetWin_"))
                sent |= PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
            return true;
        }, IntPtr.Zero);
        return sent;
    }
}
'@
        if (-not [StudioSmokeWindows]::Close($window.Id)) { throw 'The portable window did not accept a close request.' }
    }
    if (-not $window.WaitForExit(30000) -or -not $engine.WaitForExit(10000)) {
        throw 'Closing the portable window did not stop its own engine.'
    }
    foreach ($file in Get-ChildItem -LiteralPath $data -File -Filter 'opencode.db*') {
        if ([Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($file.FullName)).Contains($marker)) {
            throw 'Studio wrote the synthetic key into SQLite in plaintext.'
        }
    }
    Write-Output "Portable Studio, authenticated OpenCode $($health.version), and protected credential storage passed in $scratch."
} finally {
    foreach ($process in @($window, $engine)) {
        if ($null -ne $process -and -not $process.HasExited) {
            $process.Kill($true)
            $null = $process.WaitForExit(5000)
        }
    }
}
