# Author: Partner-Opus 2026-11-06T04:40-06:00
# A4 child launcher (pattern from opencode-pr cp097-a5/run.ps1): constructed environment, private
# XDG, absolute OPENCODE_DB, exact cached Bun, loopback-only fake provider inside the child.
# Timing runs require an already GRANTED ISC machine claim (the caller holds it). No credentials.
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]+$')][string]$Label,
  [Parameter(Mandatory)][ValidateSet('setup','normalize','measure')][string]$Phase,
  [ValidateSet('icm','noop','noopctx','noopret','noopret2','noopcv','stock')][string]$Arm = 'icm',
  [Parameter(Mandatory)][string]$Plan,
  [Parameter(Mandatory)][string]$Database,
  [ValidateSet('prod','lean','mgmt')][string]$Config = 'prod',
  [string]$Xdg = '',
  [ValidateSet('','noop','delay20','scan')][string]$Plant = '',
  [string]$Project = '',
  [switch]$Verify,
  [switch]$CpuProf,
  [int]$Callbacks = 0,   # production-shaped guarded context callbacks per request (A4_CALLBACKS)
  [switch]$GcLog,        # ordpath2: BUN_JSC_logGC=1 (per-collection kind and pause on stderr)
  [switch]$JitTimes,     # ordpath2 Phase 3: BUN_JSC_reportTotalCompileTimes=1 + in-process totalCompileTime() at window marks
  [switch]$ThreadSample,  # ordpath2: per-thread CPU every 2 s to <stem>.threads.ndjson
  [string]$ProfileWindow = ''  # ordpath2: 'startS,durS' bounded in-process profile of the measure (A4_PROFILE_WINDOW, 1 ms)
)
$ErrorActionPreference = 'Stop'
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-ordpath2'
$here = $PSScriptRoot
$core = "$root\core\packages\core"
$testDir = "$core\test\acf\context\a4"
$packet = "$testDir\packet"
$owner = [IO.File]::ReadAllText("$root\test-root-owner.json") | ConvertFrom-Json
if ($owner.owner_session -cne 'ses_e50a9950fffeDqxFqYm6WeLm4T') { throw 'Wrong owner' }
if (-not $Database.StartsWith("$root\")) { throw 'DB outside the owned root' }
if (-not (Test-Path -LiteralPath "$packet\server.js")) { throw 'Missing ICM packet' }
# XDG root per run family so ICM logs/state of separate arms never mix.
if (-not $Xdg) { $Xdg = "$root\xdg-$Label" }
foreach ($name in @('data','cache','config\opencode','state','tmp','project')) { [void][IO.Directory]::CreateDirectory((Join-Path $Xdg $name)) }
Copy-Item -LiteralPath "$here\icm.$Config.jsonc" -Destination "$Xdg\config\opencode\icm.jsonc" -Force
$testFile = "$testDir\a4-icm.test.ts"
# Concurrent launchers share the copied test: copy only when it differs, retrying a held file.
$wanted = (Get-FileHash -LiteralPath "$here\core\a4-icm.test.ts" -Algorithm SHA256).Hash
for ($try = 0; $try -lt 20; $try++) {
  if ((Test-Path -LiteralPath $testFile) -and (Get-FileHash -LiteralPath $testFile -Algorithm SHA256).Hash -eq $wanted) { break }
  try { Copy-Item -LiteralPath "$here\core\a4-icm.test.ts" -Destination $testFile -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 }
}
if ((Get-FileHash -LiteralPath $testFile -Algorithm SHA256).Hash -ne $wanted) { throw 'Test copy failed' }
$sourceHash = (Get-FileHash -LiteralPath $testFile -Algorithm SHA256).Hash.ToLowerInvariant()
$packetHash = (Get-FileHash -LiteralPath "$packet\server.js" -Algorithm SHA256).Hash.ToLowerInvariant()
$runid = [guid]::NewGuid().ToString('N').Substring(0, 12)
$out = "$root\results"
[void][IO.Directory]::CreateDirectory($out)
$info = [Diagnostics.ProcessStartInfo]::new('C:\ai-work\testing\runtime\bun-1.4.2\bun.exe')
$info.WorkingDirectory = $core
$info.UseShellExecute = $false
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$profArgs = @()
# -CpuProf: in-process JSC sampling profile (bun:jsc profile), aggregated into the result; not a timing run.
foreach ($a in @('--no-env-file','test') + $profArgs + @('--timeout','21600000',$testFile)) { $info.ArgumentList.Add($a) }
$info.Environment.Clear()
foreach ($name in @('SystemRoot','WINDIR','COMSPEC','PATHEXT','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE')) { if ([Environment]::GetEnvironmentVariable($name)) { $info.Environment[$name] = [Environment]::GetEnvironmentVariable($name) } }
$info.Environment['PATH'] = 'C:\Program Files\Git\bin;C:\ai-work\testing\runtime\bun-1.4.2;C:\Windows\System32;C:\Windows'
foreach ($name in @('TEMP','TMP','TMPDIR')) { $info.Environment[$name] = "$Xdg\tmp" }
$info.Environment['HOME'] = "$root\home"; $info.Environment['USERPROFILE'] = "$root\home"
$info.Environment['XDG_DATA_HOME'] = "$Xdg\data"; $info.Environment['XDG_CONFIG_HOME'] = "$Xdg\config"
$info.Environment['XDG_STATE_HOME'] = "$Xdg\state"; $info.Environment['XDG_CACHE_HOME'] = "$Xdg\cache"
$info.Environment['OPENCODE_DB'] = $Database
$info.Environment['A4_DB'] = $Database
$info.Environment['A4_ROOT'] = $root
$info.Environment['A4_XDG'] = $Xdg
$info.Environment['A4_PHASE'] = $Phase
$info.Environment['A4_ARM'] = $Arm
$info.Environment['A4_PLAN'] = $Plan
$info.Environment['A4_LABEL'] = $Label
$info.Environment['A4_RUN_ID'] = $runid
$info.Environment['A4_PACKET'] = $packet
if (-not $Project) { $Project = 'C:\ai-work\testing\_test-runs\icm3-a4-main\project' }  # ordpath2: sessions are bound to the base root's project path (Location only, read)
[void][IO.Directory]::CreateDirectory($Project)
$info.Environment['A4_PROJECT'] = $Project
if ($Verify) { $info.Environment['A4_VERIFY'] = '1' }
if ($Plant) { $info.Environment['A4_PLANT'] = $Plant }
if ($Callbacks) { $info.Environment['A4_CALLBACKS'] = "$Callbacks" }
if ($CpuProf) { $info.Environment['A4_PROFILE_MARKS'] = '1'; $info.Environment['A4_PROFILE'] = '1'; $info.Environment['A4_PROFILE_INTERVAL'] = '2000' }  # ordpath2: 2 ms (0.5 ms held 23 GB of traces at 50 sessions)
if ($GcLog) { $info.Environment['BUN_JSC_logGC'] = '1' }
if ($JitTimes) { $info.Environment['BUN_JSC_reportTotalCompileTimes'] = '1'; $info.Environment['A4_JIT_TIMES'] = '1' }  # ordpath2 Phase 3: JIT compile-time accounting
if ($Arm -eq 'noopcv') { $info.Environment['A4_CV_MODULE'] = 'C:\ai-work\DTD\_agent-worktrees\context-management\intelligent-context-management\icm3-ordpath2\worktree\lib\host\v2\canonical-counting.ts' }  # ordpath2
if ($env:A4_HEAP_CENSUS -eq '1') { $info.Environment['A4_HEAP_CENSUS'] = '1' }  # ordpath2: post-run live-heap census
if ($env:A4_BALLAST_SCALE) { $info.Environment['A4_BALLAST_SCALE'] = "$env:A4_BALLAST_SCALE"; $info.Environment['A4_BALLAST_MODULE'] = "$root\analysis\ballast.ts" }  # ordpath2 Phase 3: static ICM-shaped heap ballast
if ($env:A4_CHURN) { $info.Environment['A4_CHURN'] = "$env:A4_CHURN"; $info.Environment['A4_BALLAST_MODULE'] = "$root\analysis\ballast.ts" }  # ordpath2 Phase 3: medium-lived churn
if ($env:A4_LIVE_SNAPSHOT -eq '1') { $info.Environment['A4_LIVE_SNAPSHOT'] = '1'; $info.Environment['A4_SNAP_ANALYZER'] = "$root\analysis\heap-dom.ts"; $info.Environment['A4_SNAP_EXPAND'] = "$env:A4_SNAP_EXPAND"; $info.Environment['A4_SNAP_EXPAND_SHAPES'] = "$env:A4_SNAP_EXPAND_SHAPES" }  # ordpath2 Phase 3: live retained-heap attribution at window end
if ($ProfileWindow) { $info.Environment['A4_PROFILE_WINDOW'] = $ProfileWindow; $info.Environment['A4_PROFILE_INTERVAL'] = '1000' }
$p = [Diagnostics.Process]::new(); $p.StartInfo = $info
$started = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'
[void]$p.Start()
$so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
if ($ThreadSample) {
  $threadLog = "$out\$Label-$Phase-$Arm-$runid.threads.ndjson"
  while (-not $p.WaitForExit(2000)) {
    try {
      $p.Refresh(); $th = [ordered]@{}
      foreach ($x in $p.Threads) { try { $th["$($x.Id)"] = [math]::Round($x.TotalProcessorTime.TotalMilliseconds, 1) } catch {} }
      Add-Content -LiteralPath $threadLog -Value ([ordered]@{ t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); total = [math]::Round($p.TotalProcessorTime.TotalMilliseconds, 1); threads = $th } | ConvertTo-Json -Compress)
    } catch {}
  }
} else { $p.WaitForExit() }
$stem = "$out\$Label-$Phase-$Arm-$runid"
[IO.File]::WriteAllText("$stem.stdout.log", $so.GetAwaiter().GetResult())
[IO.File]::WriteAllText("$stem.stderr.log", $se.GetAwaiter().GetResult())
$receipt = [ordered]@{ started=$started; ended=(Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'); pid=$p.Id; exit=$p.ExitCode; runID=$runid; label=$Label; phase=$Phase; arm=$Arm; config=$Config; callbacks=$Callbacks; plant=$Plant; project=$Project; plan=$Plan; db=$Database; xdg=$Xdg; testSha256=$sourceHash; packetServerSha256=$packetHash }
[IO.File]::WriteAllText("$stem.receipt.json", ($receipt | ConvertTo-Json))
$receipt | ConvertTo-Json -Compress
$se.GetAwaiter().GetResult().Split("`n") | Select-Object -Last 25
