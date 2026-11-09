# Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-08T20:04-06:00
# M3b native refresh walk launcher (pattern from testing/icm3-a4/run-a4.ps1): constructed environment, private
# XDG, exact cached Bun, loopback-only fake provider inside the child. Functional, not a timing run. No credentials.
param([ValidateSet('seam','absent')][string]$Arm = 'seam', [switch]$Rebuild, [ValidateSet('','lying-seam','no-date-change')][string]$Plant = '')
$ErrorActionPreference = 'Stop'
$venue = 'C:\ai-work\testing\_test-runs\icm3-a4-main'
$root = "$venue\m3b"
$here = $PSScriptRoot
$core = "$venue\core\packages\core"
$testDir = "$core\test\acf\context\m3b"
$packet = "$testDir\packet"
$owner = [IO.File]::ReadAllText("$venue\test-root-owner.json") | ConvertFrom-Json
if ($owner.owner_session -cne 'ses_e4fcdacdcffeop9nbUETrGha9P') { throw 'Wrong owner' }
[void][IO.Directory]::CreateDirectory($testDir); [void][IO.Directory]::CreateDirectory($root)
if ($Rebuild -and (Test-Path -LiteralPath $packet)) { Remove-Item -LiteralPath $packet -Recurse -Force }
if (-not (Test-Path -LiteralPath "$packet\server.js")) {
  & 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe' "$here\build-packet.mjs" $packet "$venue\core" | Out-File "$root-packet.log"
  if ($LASTEXITCODE -ne 0) { throw "packet build failed" }
}
Copy-Item -LiteralPath "$here\core\m3b-refresh.test.ts" -Destination "$testDir\m3b-refresh.test.ts" -Force
# A fresh run root per arm: database, XDG and results.
foreach ($name in @("$arm.db", "$arm.db-shm", "$arm.db-wal", "xdg-$Arm", "result-$Arm.json")) {
  $p = Join-Path $root $name; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
}
$xdg = "$root\xdg-$Arm"
foreach ($name in @('data','cache','config\opencode','state','tmp')) { [void][IO.Directory]::CreateDirectory((Join-Path $xdg $name)) }
[void][IO.Directory]::CreateDirectory("$root\project"); [void][IO.Directory]::CreateDirectory("$root\home")
Copy-Item -LiteralPath "$here\icm.jsonc" -Destination "$xdg\config\opencode\icm.jsonc" -Force
$info = [Diagnostics.ProcessStartInfo]::new('C:\ai-work\testing\runtime\bun-1.4.2\bun.exe')
$info.WorkingDirectory = $core
$info.UseShellExecute = $false
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
foreach ($a in @('--no-env-file','test','--timeout','600000',"$testDir\m3b-refresh.test.ts")) { $info.ArgumentList.Add($a) }
$info.Environment.Clear()
foreach ($name in @('SystemRoot','WINDIR','COMSPEC','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE')) { if ([Environment]::GetEnvironmentVariable($name)) { $info.Environment[$name] = [Environment]::GetEnvironmentVariable($name) } }
$info.Environment['PATH'] = 'C:\Program Files\Git\bin;C:\ai-work\testing\runtime\bun-1.4.2;C:\Windows\System32;C:\Windows'
foreach ($name in @('TEMP','TMP','TMPDIR')) { $info.Environment[$name] = "$xdg\tmp" }
$info.Environment['HOME'] = "$root\home"; $info.Environment['USERPROFILE'] = "$root\home"
$info.Environment['XDG_DATA_HOME'] = "$xdg\data"; $info.Environment['XDG_CONFIG_HOME'] = "$xdg\config"
$info.Environment['XDG_STATE_HOME'] = "$xdg\state"; $info.Environment['XDG_CACHE_HOME'] = "$xdg\cache"
$info.Environment['OPENCODE_DB'] = "$root\$Arm.db"
$info.Environment['M3B_ROOT'] = $root
$info.Environment['M3B_ARM'] = $Arm
$info.Environment['M3B_PACKET'] = $packet
if ($Plant) { $info.Environment['M3B_PLANT'] = $Plant }
$p = [Diagnostics.Process]::new(); $p.StartInfo = $info
[void]$p.Start()
$so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
[IO.File]::WriteAllText("$root\$Arm.stdout.log", $so.GetAwaiter().GetResult())
[IO.File]::WriteAllText("$root\$Arm.stderr.log", $se.GetAwaiter().GetResult())
"child exit $($p.ExitCode)"
# The launcher's own status is the walk's result, so a caller's $LASTEXITCODE or && sees a failed walk.
exit $p.ExitCode
