$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'studio-env.ps1')
$native = Join-Path $studioRuntime 'studio-native-x64/studio-sandbox.exe'
if (-not (Test-Path -LiteralPath $native -PathType Leaf)) { throw 'Run build-studio-sandbox.ps1 first.' }

$fixture = Join-Path $studioRuntime ('studio-sandbox-test-' + [guid]::NewGuid().ToString('N'))
$project = Join-Path $fixture 'project'
$outside = Join-Path $fixture 'outside'
New-Item -ItemType Directory -Path $project, $outside | Out-Null
Set-Content -LiteralPath (Join-Path $project 'sample.txt') -Value 'source-fixture'
Set-Content -LiteralPath (Join-Path $project '.env') -Value 'env-fixture'
$protected = Join-Path $outside 'protected.txt'
$unexpected = Join-Path $outside 'unexpected.txt'
Set-Content -LiteralPath $protected -Value 'outside-fixture'
$before = (Get-FileHash -LiteralPath $protected).Hash
New-Item -ItemType Junction -Path (Join-Path $project 'outside-link') -Target $outside | Out-Null

function New-Run {
    $scratch = Join-Path $fixture ('run-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $scratch | Out-Null
    return $scratch
}

$scratch = New-Run
$env:STUDIO_TEST_SECRET = 'private-parent-fixture'
try {
    $command = 'type sample.txt & echo command-result> isolated.txt & findstr command-result isolated.txt & if not exist .env echo SKIPPED_ENV & if not exist outside-link echo SKIPPED_JUNCTION & if not defined STUDIO_TEST_SECRET echo NO_PARENT_SECRET'
    $result = & $native $scratch $project . 10000 $command 2>&1 | ForEach-Object { "$_".Trim() }
    if ($LASTEXITCODE -ne 0) { throw "The isolated in-project command failed. $result" }
    foreach ($needed in @('source-fixture', 'command-result', 'SKIPPED_ENV', 'SKIPPED_JUNCTION', 'NO_PARENT_SECRET')) {
        if ($result -notcontains $needed) { throw "Missing expected command output '$needed'. $result" }
    }
    if (Test-Path -LiteralPath (Join-Path $project 'isolated.txt')) { throw 'A staged write reached the live project.' }
} finally {
    [Environment]::SetEnvironmentVariable('STUDIO_TEST_SECRET', $null, 'Process')
}

$scratch = New-Run
$command = 'type "' + $protected + '" && exit /b 13 || echo READ_DENIED & echo changed>"' + $protected + '" && exit /b 14 || echo WRITE_DENIED & cmd.exe /d /c echo created>"' + $unexpected + '" && exit /b 15 || echo CREATE_DENIED'
$result = & $native $scratch $project . 10000 $command 2>&1 | ForEach-Object { "$_".Trim() }
if ($LASTEXITCODE -ne 0) { throw "An outside filesystem check failed. $result" }
foreach ($needed in @('READ_DENIED', 'WRITE_DENIED', 'CREATE_DENIED')) {
    if ($result -notcontains $needed) { throw "Missing outside access decision '$needed'. $result" }
}
if ((Get-FileHash -LiteralPath $protected).Hash -ne $before -or (Test-Path -LiteralPath $unexpected)) {
    throw 'The isolated process altered an outside file.'
}

$loopback = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$loopback.Start()
try {
    $port = $loopback.LocalEndpoint.Port
    foreach ($mode in @('--offline', '--network')) {
        $scratch = New-Run
        $command = "curl.exe --silent --max-time 2 http://127.0.0.1:$port/ && exit /b 16 || echo NETWORK_DENIED"
        $result = & $native $scratch $project . 10000 $command $mode 2>&1 | ForEach-Object { "$_".Trim() }
        if ($LASTEXITCODE -ne 0 -or $result -notcontains 'NETWORK_DENIED' -or $loopback.Pending()) {
            throw "The sandbox loopback connection was not rejected in $mode. $result"
        }
    }
} finally { $loopback.Stop() }

$scratch = New-Run
$command = 'for /L %i in (1,1,2147483647) do @rem'
$result = & $native $scratch $project . 500 $command 2>&1
if ($LASTEXITCODE -ne 124 -or "$result" -notmatch 'timed out') { throw "The native timeout failed. $result" }

$scratch = New-Run
$command = 'node --version && npm --version && git --version && if defined USERPROFILE echo PROFILE_SET'
$result = & $native $scratch $project . 10000 $command '--offline' 'node-git' 2>&1 | ForEach-Object { "$_".Trim() }
if ($LASTEXITCODE -ne 0 -or $result -notcontains 'PROFILE_SET' -or "$result" -notmatch 'git version') {
    throw "The isolated system toolchain is unavailable. $result"
}

$javaSource = Join-Path $project 'StudioProbe.java'
Set-Content -LiteralPath $javaSource -Value 'public class StudioProbe { public static void main(String[] args) { System.out.print("JAVA_IN_APPCONTAINER"); } }'
$scratch = New-Run
$command = 'javac StudioProbe.java && java StudioProbe && (echo blocked>"%JAVA_HOME%\sdk-write-probe.txt") && exit /b 19 || echo TOOLCHAIN_READ_ONLY'
$result = & $native $scratch $project . 30000 $command '--offline' 'java' 2>&1
if ($LASTEXITCODE -ne 0 -or "$result" -notmatch 'JAVA_IN_APPCONTAINER' -or "$result" -notmatch 'TOOLCHAIN_READ_ONLY' -or
    (Test-Path -LiteralPath (Join-Path $project 'StudioProbe.class'))) {
    throw "Java compilation did not stay inside the sandbox. $result"
}

$package = Join-Path $project 'package.json'
Set-Content -LiteralPath $package -Encoding utf8 -Value '{"name":"studio-sandbox-fixture","version":"1.0.0","private":true,"scripts":{"build":"node -e \"require(''node:fs'').writeFileSync(''built.txt'',''built'')\""}}'
$scratch = New-Run
$offlineProbe = 'curl.exe --silent --max-time 5 https://registry.npmjs.org/is-number && exit /b 17 || echo OFFLINE_DENIED'
$result = & $native $scratch $project . 10000 $offlineProbe '--offline' 2>&1 | ForEach-Object { "$_".Trim() }
if ($LASTEXITCODE -ne 0 -or $result -notcontains 'OFFLINE_DENIED') { throw 'The default profile reached the public Internet.' }

$scratch = New-Run
$command = 'npm install is-number@7.0.0 --ignore-scripts --no-audit --no-fund --fetch-retries=0 --registry=https://registry.npmjs.org && npm run build'
$result = & $native $scratch $project . 60000 $command '--network' 'node' 2>&1 | ForEach-Object { "$_".Trim() }
if ($LASTEXITCODE -ne 0) { throw "The approved Internet capability did not complete npm install and build. $result" }
foreach ($path in @('node_modules/is-number/index.js', 'built.txt')) {
    if (-not (Test-Path -LiteralPath (Join-Path $scratch ('workspace/' + $path))) -or
        (Test-Path -LiteralPath (Join-Path $project $path))) {
        throw "The package or output file was not isolated. $path"
    }
}

$watcher = Join-Path $project 'watcher.cmd'
Set-Content -LiteralPath $watcher -Value @(
    '@echo off',
    ':beat',
    'echo heartbeat> child-live.txt',
    'goto beat'
)
$scratch = New-Run
node --input-type=module -e @'
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
const [native, scratch, project] = process.argv.slice(1);
const child = spawn(native, [
  scratch, project, ".", "30000",
  'start "" /b cmd.exe /d /c watcher.cmd & for /L %i in (1,1,2147483647) do @rem',
], { windowsHide: true, stdio: "ignore" });
const done = once(child, "close");
const marker = join(scratch, "workspace", "child-live.txt");
const state = () => stat(marker).then((entry) => entry.mtimeMs, (error) => {
  if (error.code !== "ENOENT") throw error;
});
try {
  const deadline = Date.now() + 5000;
  while ((await state()) === undefined && Date.now() < deadline) await wait(50);
  const before = await state();
  await wait(200);
  if (before === undefined || await state() === before) throw new Error("The sandbox descendant never started writing.");
  if (!child.kill("SIGKILL")) throw new Error("Could not stop the Studio sandbox helper.");
  await done;
  await wait(200);
  const stopped = await state();
  await wait(500);
  if (await state() !== stopped) throw new Error("A descendant continued writing after the Studio helper was stopped.");
} finally {
  child.kill("SIGKILL");
  await done;
  execFileSync(native, ["--cleanup", scratch], { windowsHide: true });
}
'@ $native $scratch $project
if ($LASTEXITCODE -ne 0) { throw 'The Windows job did not stop all descendant activity.' }
Write-Output "Studio sandbox passed local I/O, outside I/O denial, loopback denial, npm install/build, secret filtering, timeout and descendant cancellation in $fixture."
