param(
    [switch]$RegisterProfile
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')

$runId = [guid]::NewGuid().ToString('N')
$lab = Join-Path $studioRuntime ('appcontainer-probe-' + $runId)
$env:STUDIO_PROBE_PROFILE = 'OpenCodeStudio.IsolationProbe.' + $runId
$staged = Join-Path $lab 'workspace'
$outside = Join-Path $lab 'outside'
New-Item -ItemType Directory -Path $outside -Force | Out-Null
Set-Content -LiteralPath (Join-Path $outside 'protected.txt') -Value 'outside fixture'

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$installation = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $installation) { throw 'MSVC x64 is required to compile the Windows isolation test.' }
$shellPath = Join-Path $installation 'Common7/Tools/Launch-VsDevShell.ps1'
& $shellPath -Arch amd64 -HostArch amd64 -SkipAutomaticLocation

$probe = Join-Path $lab 'probe.exe'
$source = Join-Path $PSScriptRoot 'appcontainer-probe.cpp'
Push-Location -LiteralPath $lab
try {
    cl.exe /nologo /std:c++20 /W4 /EHsc /MT $source "/Fe:$probe" /link userenv.lib advapi32.lib
    if ($LASTEXITCODE -ne 0) { throw 'The AppContainer isolation probe did not compile.' }
} finally { Pop-Location }

& $probe --make-staged $staged
if ($LASTEXITCODE -ne 0) { throw 'Could not create the test workspace with its own AppContainer ACL and low integrity.' }
Copy-Item -LiteralPath $probe -Destination (Join-Path $staged 'probe.exe')
Set-Content -LiteralPath (Join-Path $staged 'allowed.txt') -Value 'workspace fixture'

$before = (Get-FileHash -LiteralPath (Join-Path $outside 'protected.txt')).Hash
$env:STUDIO_PROBE_SECRET = [guid]::NewGuid().ToString('N')
if ($RegisterProfile) { $env:STUDIO_PROBE_REGISTER = '1' }
else { [Environment]::SetEnvironmentVariable('STUDIO_PROBE_REGISTER', $null, 'Process') }
try {
    & $probe $staged $outside
    if ($LASTEXITCODE -ne 0) { throw "AppContainer probe failed in $lab (exit $LASTEXITCODE)." }
} finally {
    foreach ($name in @('STUDIO_PROBE_SECRET', 'STUDIO_PROBE_PROFILE', 'STUDIO_PROBE_REGISTER')) {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
}
$after = (Get-FileHash -LiteralPath (Join-Path $outside 'protected.txt')).Hash
if ($before -ne $after -or (Test-Path -LiteralPath (Join-Path $outside 'unexpected.txt'))) {
    throw 'An AppContainer process changed the outside fixture.'
}
foreach ($name in @('parent.txt', 'child.txt')) {
    if (-not (Test-Path -LiteralPath (Join-Path $staged $name))) { throw "The in-scope $name was not created." }
}
Write-Output "Windows AppContainer experiment passed for parent and child processes in $lab."
