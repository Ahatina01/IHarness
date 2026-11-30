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
$jdk = (Get-Command javac.exe -ErrorAction Stop).Source
$jar = Join-Path (Split-Path -Parent $jdk) 'jar.exe'
$javaClasses = Join-Path $nativeBuild 'gradle-compat-classes'
New-Item -ItemType Directory -Path $javaClasses -Force | Out-Null
$javaSources = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'studio-gradle') -Filter '*.java'
& $jdk --release 17 -d $javaClasses @($javaSources.FullName)
if ($LASTEXITCODE -ne 0) { throw 'The Gradle AppContainer helper did not compile.' }
$manifest = Join-Path $nativeBuild 'gradle-compat-manifest.mf'
Set-Content -LiteralPath $manifest -Encoding ascii -Value "Premain-Class: studio.sandbox.GradleCompatibility`n"
& $jar --create --file (Join-Path $nativeBuild 'studio-gradle-compat.jar') --manifest $manifest -C $javaClasses .
if ($LASTEXITCODE -ne 0) { throw 'The Gradle AppContainer helper was not packaged.' }
Push-Location -LiteralPath $nativeBuild
try {
    cl.exe /nologo /std:c++20 /W4 /WX /EHsc /MT /O2 $source "/Fe:$binary" /link userenv.lib advapi32.lib
    if ($LASTEXITCODE -ne 0) { throw 'The Studio sandbox launcher did not compile.' }
} finally { Pop-Location }
