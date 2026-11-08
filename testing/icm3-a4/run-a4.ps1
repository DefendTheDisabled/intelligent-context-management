# Author: Partner-Opus 2026-11-06T04:40-06:00
# A4 child launcher (pattern from opencode-pr cp097-a5/run.ps1): constructed environment, private
# XDG, absolute OPENCODE_DB, exact cached Bun, loopback-only fake provider inside the child.
# Timing runs require an already GRANTED ISC machine claim (the caller holds it). No credentials.
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]+$')][string]$Label,
  [Parameter(Mandatory)][ValidateSet('setup','normalize','measure')][string]$Phase,
  [ValidateSet('icm','noop','noopctx','stock')][string]$Arm = 'icm',
  [Parameter(Mandatory)][string]$Plan,
  [Parameter(Mandatory)][string]$Database,
  [ValidateSet('prod','lean','mgmt')][string]$Config = 'prod',
  [string]$Xdg = '',
  [ValidateSet('','noop','delay20','scan')][string]$Plant = '',
  [string]$Project = '',
  [switch]$Verify,
  [switch]$CpuProf,
  [int]$Callbacks = 0,  # production-shaped guarded context callbacks per request (A4_CALLBACKS)
  [ValidatePattern('^((late|overlap|reject):[A-Za-z.]+:\d+)?$')][string]$OwnPlant = '',  # D3 timer calibration plant on ICM's own promise (A4_OWN_PLANT)
  [switch]$HeapProbe,  # D3 heap probe: GC + heap samples after ICM's context callback and at the provider (A4_HEAP_PROBE); never a timing run
  [ValidatePattern('^(busy:\d+:\d+)?$')][string]$MainPlant = '',  # 100-session: planted main-thread busy-wait <ms> every <periodMs> during the concurrent schedule (A4_MAIN_PLANT), calibrating the main-thread CPU sampler
[int]$PoolBudgetMb = 0,  # 100-session limits override: ICM row-index pool budget in MiB (A4_POOL_BUDGET_MB; 0 = ICM's default)
[int]$BallastMb = 0,  # G5 burst-tail discriminator: retained heap ballast in MiB shaped like index entries (A4_BALLAST_MB)
[int]$RetentionCeilingMb = 0,  # 100-session limits override: ICM recovery-retention ceiling in MiB (A4_RETENTION_CEILING_MB; 0 = default)
[string]$ProfileWindow = ''  # short JSC profile windows "<startS>:<durS>[,...]" from the concurrent schedule start (A4_PROFILE_WINDOW); not a timing run
)
$ErrorActionPreference = 'Stop'
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-main'
$here = $PSScriptRoot
$core = "$root\core\packages\core"
$testDir = "$core\test\acf\context\a4"
$packet = "$testDir\packet"
$owner = [IO.File]::ReadAllText("$root\test-root-owner.json") | ConvertFrom-Json
if ($owner.owner_session -cne 'ses_e4fcdacdcffeop9nbUETrGha9P') { throw 'Wrong owner' }
if (-not $Database.StartsWith("$root\")) { throw 'DB outside the owned root' }
if (-not (Test-Path -LiteralPath "$packet\server.js")) { throw 'Missing ICM packet' }
# XDG root per run family so ICM logs/state of separate arms never mix.
if (-not $Xdg) { $Xdg = "$root\xdg-$Label" }
foreach ($name in @('data','cache','config\opencode','state','tmp','project')) { [void][IO.Directory]::CreateDirectory((Join-Path $Xdg $name)) }
Copy-Item -LiteralPath "$here\icm.$Config.jsonc" -Destination "$Xdg\config\opencode\icm.jsonc" -Force
$testFile = "$testDir\a4-icm.test.ts"
# Concurrent launchers share the copied files: copy each only when it differs, retrying a held file.
# seed-census.ts is the harness's finishing-seed census (recheck 7d0f13d8 R1), imported by the test.
foreach ($name in 'a4-icm.test.ts', 'seed-census.ts') {
  $src = "$here\core\$name"; $dst = "$testDir\$name"
  $wanted = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
  for ($try = 0; $try -lt 20; $try++) {
    if ((Test-Path -LiteralPath $dst) -and (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash -eq $wanted) { break }
    try { Copy-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if ((Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash -ne $wanted) { throw "Test copy failed: $name" }
}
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
if (-not $Project) { $Project = "$root\project" }
[void][IO.Directory]::CreateDirectory($Project)
$info.Environment['A4_PROJECT'] = $Project
if ($Verify) { $info.Environment['A4_VERIFY'] = '1' }
if ($Plant) { $info.Environment['A4_PLANT'] = $Plant }
if ($Callbacks) { $info.Environment['A4_CALLBACKS'] = "$Callbacks" }
if ($CpuProf) { $info.Environment['A4_PROFILE_MARKS'] = '1'; $info.Environment['A4_PROFILE'] = '1' }
if ($ProfileWindow) { $info.Environment['A4_PROFILE_WINDOW'] = $ProfileWindow }
if ($OwnPlant) { $info.Environment['A4_OWN_PLANT'] = $OwnPlant }
if ($HeapProbe) { $info.Environment['A4_HEAP_PROBE'] = '1' }
if ($MainPlant) { $info.Environment['A4_MAIN_PLANT'] = $MainPlant }
if ($PoolBudgetMb -gt 0) { $info.Environment['A4_POOL_BUDGET_MB'] = [string]$PoolBudgetMb }
if ($BallastMb -gt 0) { $info.Environment['A4_BALLAST_MB'] = [string]$BallastMb }
if ($Passes) { $info.Environment['A4_PASSES'] = '1' }
if ($RetentionCeilingMb -gt 0) { $info.Environment['A4_RETENTION_CEILING_MB'] = [string]$RetentionCeilingMb }
$p = [Diagnostics.Process]::new(); $p.StartInfo = $info
$started = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'
[void]$p.Start()
$so = $p.StandardOutput.ReadToEndAsync(); $se = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
$stem = "$out\$Label-$Phase-$Arm-$runid"
[IO.File]::WriteAllText("$stem.stdout.log", $so.GetAwaiter().GetResult())
[IO.File]::WriteAllText("$stem.stderr.log", $se.GetAwaiter().GetResult())
$receipt = [ordered]@{ started=$started; ended=(Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'); pid=$p.Id; exit=$p.ExitCode; runID=$runid; label=$Label; phase=$Phase; arm=$Arm; config=$Config; callbacks=$Callbacks; plant=$Plant; ownPlant=$OwnPlant; heapProbe=[bool]$HeapProbe; mainPlant=$MainPlant; poolBudgetMb=$PoolBudgetMb; ballastMb=$BallastMb; passes=[bool]$Passes; retentionCeilingMb=$RetentionCeilingMb; project=$Project; plan=$Plan; db=$Database; xdg=$Xdg; testSha256=$sourceHash; packetServerSha256=$packetHash }
[IO.File]::WriteAllText("$stem.receipt.json", ($receipt | ConvertTo-Json))
$receipt | ConvertTo-Json -Compress
$se.GetAwaiter().GetResult().Split("`n") | Select-Object -Last 25
