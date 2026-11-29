$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$installation = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $installation) { throw 'MSVC x64 is required to compile the Studio sandbox.' }
$nativeBuild = Join-Path $studioRuntime 'studio-native-x64'
New-Item -ItemType Directory -Path $nativeBuild -Force | Out-Null
$shellPath = Join-Path $installation 'Common7/Tools/Launch-VsDevShell.ps1'
& $shellPath -Arch amd64 -HostArch amd64 -SkipAutomaticLocation
$source = Join-Path $PSScriptRoot 'studio-sandbox.cpp'
$binary = Join-Path $nativeBuild 'studio-sandbox.exe'
Push-Location -LiteralPath $nativeBuild
try {
    cl.exe /nologo /std:c++20 /W4 /WX /EHsc /MT /O2 $source "/Fe:$binary" /link userenv.lib advapi32.lib
    if ($LASTEXITCODE -ne 0) { throw 'The Studio sandbox launcher did not compile.' }
} finally { Pop-Location }
