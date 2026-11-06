# Author: Partner-Opus 2026-11-06T04:50-06:00
# A4 v1-baseline launcher: the real v1 plugin from the owned 7e205dda archive, constructed environment,
# private XDG, cached Bun 1.4.2. Reads the post-setup v2 DB read-only. No network, no credentials.
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]+$')][string]$Label,
  [Parameter(Mandatory)][string]$Plan,
  [Parameter(Mandatory)][string]$Source,
  [ValidateSet('prod','lean')][string]$Config = 'prod',
  [ValidateSet('','noop','delay20','scan')][string]$Plant = '',
  [string]$Project = '',
  [int]$FlushMs = 0,
  [ValidateSet('all','replay','measure')][string]$Stage = 'all'
)
$ErrorActionPreference = 'Stop'
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-main'
$here = $PSScriptRoot
$owner = [IO.File]::ReadAllText("$root\test-root-owner.json") | ConvertFrom-Json
if ($owner.owner_session -cne 'ses_e4fcdacdcffeop9nbUETrGha9P') { throw 'Wrong owner' }
if (-not $Source.StartsWith("$root\")) { throw 'Source outside the owned root' }
$xdg = "$root\xdg-v1-$Label"
$runid = [guid]::NewGuid().ToString('N').Substring(0, 12)
if ($Stage -eq 'measure') {
  # Each measure run starts from the replayed sidecar state: a private copy, logs and snapshots excluded.
  if (-not (Test-Path -LiteralPath "$root\v1state-$Label.ndjson")) { throw "No replayed state for $Label" }
  $copy = "$root\xdg-v1-$Label-m-$runid"
  & robocopy $xdg $copy /E /XD logs /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed $LASTEXITCODE" }
  $xdg = $copy
}
foreach ($name in @('data','cache','config\opencode','state','tmp')) { [void][IO.Directory]::CreateDirectory((Join-Path $xdg $name)) }
Copy-Item -LiteralPath "$here\icm.$Config.jsonc" -Destination "$xdg\config\opencode\icm.jsonc" -Force
[void][IO.Directory]::CreateDirectory("$root\v1\a4")
Copy-Item -LiteralPath "$here\v1\a4-v1.ts" -Destination "$root\v1\a4\a4-v1.ts" -Force
if (-not $Project) { $Project = "$root\project" }
$out = "$root\results"
$info = [Diagnostics.ProcessStartInfo]::new('C:\ai-work\testing\runtime\bun-1.4.2\bun.exe')
$info.WorkingDirectory = "$root\v1"
$info.UseShellExecute = $false
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
foreach ($a in @('--no-env-file','run',"$root\v1\a4\a4-v1.ts")) { $info.ArgumentList.Add($a) }
$info.Environment.Clear()
foreach ($name in @('SystemRoot','WINDIR','COMSPEC','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE')) { if ([Environment]::GetEnvironmentVariable($name)) { $info.Environment[$name] = [Environment]::GetEnvironmentVariable($name) } }
$info.Environment['PATH'] = 'C:\Program Files\Git\bin;C:\ai-work\testing\runtime\bun-1.4.2;C:\Windows\System32;C:\Windows'
foreach ($name in @('TEMP','TMP','TMPDIR')) { $info.Environment[$name] = "$xdg\tmp" }
$info.Environment['HOME'] = "$root\home"; $info.Environment['USERPROFILE'] = "$root\home"
$info.Environment['XDG_DATA_HOME'] = "$xdg\data"; $info.Environment['XDG_CONFIG_HOME'] = "$xdg\config"
$info.Environment['XDG_STATE_HOME'] = "$xdg\state"; $info.Environment['XDG_CACHE_HOME'] = "$xdg\cache"
$info.Environment['A4_ROOT'] = $root
$info.Environment['A4_PLAN'] = $Plan
$info.Environment['A4_LABEL'] = $Label
$info.Environment['A4_RUN_ID'] = $runid
$info.Environment['A4_PROJECT'] = $Project
$info.Environment['A4V1_SOURCE'] = $Source
if ($Plant) { $info.Environment['A4_PLANT'] = $Plant }
if ($FlushMs) { $info.Environment['A4V1_FLUSH_MS'] = [string]$FlushMs }
$info.Environment['A4V1_STAGE'] = $Stage
$p = [Diagnostics.Process]::new(); $p.StartInfo = $info
$started = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'
[void]$p.Start()
$so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
$stem = "$out\$Label-v1-$runid"
[IO.File]::WriteAllText("$stem.stdout.log", $so.GetAwaiter().GetResult())
[IO.File]::WriteAllText("$stem.stderr.log", $se.GetAwaiter().GetResult())
$hash = (Get-FileHash -LiteralPath "$root\v1\a4\a4-v1.ts" -Algorithm SHA256).Hash.ToLowerInvariant()
$receipt = [ordered]@{ started=$started; ended=(Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'); pid=$p.Id; exit=$p.ExitCode; runID=$runid; label=$Label; config=$Config; plant=$Plant; plan=$Plan; source=$Source; stage=$Stage; xdg=$xdg; driverSha256=$hash }
[IO.File]::WriteAllText("$stem.receipt.json", ($receipt | ConvertTo-Json))
$receipt | ConvertTo-Json -Compress
$so.GetAwaiter().GetResult().Split("`n") | Select-Object -Last 5
$se.GetAwaiter().GetResult().Split("`n") | Select-Object -Last 25
