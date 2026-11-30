$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')
& (Join-Path $PSScriptRoot 'build-studio-sandbox.ps1')
Copy-Item -LiteralPath (Join-Path $studioRuntime 'studio-native-x64/studio-sandbox.exe') `
    -Destination (Join-Path $studioRoot 'opencode-2.4.2/packages/desktop/resources/studio-sandbox.exe') -Force
Copy-Item -LiteralPath (Join-Path $studioRuntime 'studio-native-x64/studio-gradle-compat.jar') `
    -Destination (Join-Path $studioRoot 'opencode-2.4.2/packages/desktop/resources/studio-gradle-compat.jar') -Force
& (Join-Path $PSScriptRoot 'build-upstream.ps1')
