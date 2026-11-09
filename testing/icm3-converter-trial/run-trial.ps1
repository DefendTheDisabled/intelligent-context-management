# Author: Partner-Opus 2026-11-09T02:45-06:00
# M3d converter trial, native tier launcher (pattern: testing/icm3-a6r/run-a6r.ps1). Builds the unmodified ICM packet from
# this worktree into the prepared Core's test tree, copies trial-walk.test.ts beside it, and runs it in Core's own test
# layer with a constructed environment: private HOME/TEMP/XDG under the run root INSIDE the trial venue, exact cached Bun,
# no network (the walk replaces fetch and the provider is an in-process fake). Real-session copies are read from the
# venue; nothing is written outside it except the packet and test file (code only) in the Core test tree, removed by -Clean.
#   pwsh -NoProfile -File testing/icm3-converter-trial/run-trial.ps1 -Core <prepared core root> [-Label native] [-Sessions id,id] [-Clean]
param(
  [Parameter(Mandatory)][string]$Core,
  [ValidatePattern('^native(-[a-z0-9]+)?$')][string]$Label = 'native',
  [string]$Sessions = '',
  [switch]$Clean
)
$ErrorActionPreference = 'Stop'
$venue = 'C:\ai-work\testing\_test-runs\icm3-converter-trial'
$here = $PSScriptRoot
$worktree = (Resolve-Path "$here\..\..").Path
$bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$coreDir = Join-Path $Core 'packages\core'
$testDir = Join-Path $coreDir 'test\acf\context\converter-trial'
if ($Clean) { if (Test-Path -LiteralPath $testDir) { Remove-Item -LiteralPath $testDir -Recurse -Force }; "removed $testDir"; exit 0 }
$owner = [IO.File]::ReadAllText("$venue\test-root-owner.json") | ConvertFrom-Json
if ($owner.owner_session -cne 'ses_e42603918fferTKxxLdkpItjV9') { throw 'Wrong venue owner' }
if (-not (Test-Path -LiteralPath "$Core\node_modules")) { throw "Core at $Core is not prepared" }
$packet = Join-Path $testDir 'packet'
[void][IO.Directory]::CreateDirectory($testDir)
if (-not (Test-Path -LiteralPath "$packet\server.js")) {
  & $bun "$here\build-packet.mjs" $packet $Core | Out-File "$venue\packet-build.log"
  if ($LASTEXITCODE -ne 0) { throw 'packet build failed' }
}
Copy-Item -LiteralPath "$here\trial-walk.test.ts" -Destination "$testDir\trial-walk.test.ts" -Force
$run = "$venue\$Label"
if (Test-Path -LiteralPath $run) { throw "run root $run exists; choose a new -Label" }
foreach ($name in @('data','cache','config\opencode','state','tmp')) { [void][IO.Directory]::CreateDirectory("$run\xdg\$name") }
[void][IO.Directory]::CreateDirectory("$run\home")
Copy-Item -LiteralPath "$here\icm.jsonc" -Destination "$run\xdg\config\opencode\icm.jsonc"
$info = [Diagnostics.ProcessStartInfo]::new($bun)
$info.WorkingDirectory = $coreDir
$info.UseShellExecute = $false
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
foreach ($a in @('--no-env-file','test','--timeout','3600000',"$testDir\trial-walk.test.ts")) { $info.ArgumentList.Add($a) }
$info.Environment.Clear()
foreach ($name in @('SystemRoot','WINDIR','COMSPEC','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE')) { if ([Environment]::GetEnvironmentVariable($name)) { $info.Environment[$name] = [Environment]::GetEnvironmentVariable($name) } }
$info.Environment['PATH'] = 'C:\Program Files\Git\bin;C:\ai-work\testing\runtime\bun-1.4.2;C:\Windows\System32;C:\Windows'
foreach ($name in @('TEMP','TMP','TMPDIR')) { $info.Environment[$name] = "$run\xdg\tmp" }
$info.Environment['HOME'] = "$run\home"; $info.Environment['USERPROFILE'] = "$run\home"
$info.Environment['XDG_DATA_HOME'] = "$run\xdg\data"; $info.Environment['XDG_CONFIG_HOME'] = "$run\xdg\config"
$info.Environment['XDG_STATE_HOME'] = "$run\xdg\state"; $info.Environment['XDG_CACHE_HOME'] = "$run\xdg\cache"
$info.Environment['OPENCODE_DB'] = "$run\trial.db"
$info.Environment['TRIAL_ROOT'] = $run
$info.Environment['TRIAL_PACKET'] = $packet
$info.Environment['TRIAL_ICM'] = $worktree
$info.Environment['TRIAL_CORE'] = (Split-Path $Core -Leaf)
if ($Sessions) { $info.Environment['TRIAL_SESSIONS'] = $Sessions }
$p = [Diagnostics.Process]::new(); $p.StartInfo = $info
[void]$p.Start()
$so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
[IO.File]::WriteAllText("$run\walk.stdout.log", $so.GetAwaiter().GetResult())
[IO.File]::WriteAllText("$run\walk.stderr.log", $se.GetAwaiter().GetResult())
"child exit $($p.ExitCode)"
exit $p.ExitCode
