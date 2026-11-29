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
    $scratch = New-Run
    $port = $loopback.LocalEndpoint.Port
    $command = "curl.exe --silent --max-time 2 http://127.0.0.1:$port/ && exit /b 16 || echo NETWORK_DENIED"
    $result = & $native $scratch $project . 10000 $command 2>&1 | ForEach-Object { "$_".Trim() }
    if ($LASTEXITCODE -ne 0 -or $result -notcontains 'NETWORK_DENIED' -or $loopback.Pending()) {
        throw "The sandbox loopback connection was not rejected. $result"
    }
} finally { $loopback.Stop() }

$scratch = New-Run
$command = 'for /L %i in (1,1,2147483647) do @rem'
$result = & $native $scratch $project . 500 $command 2>&1
if ($LASTEXITCODE -ne 124 -or "$result" -notmatch 'timed out') { throw "The native timeout failed. $result" }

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
Write-Output "Studio sandbox passed local I/O, outside I/O denial, loopback denial, secret filtering, timeout and descendant cancellation in $fixture."
