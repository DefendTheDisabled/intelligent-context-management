# Author: Partner-Opus 2026-11-06T07:16-06:00
# A4 concurrency batch: P50 population runs, each on a fresh copy of db\p50.db, with a memory
# watchdog (stops the run if system available memory falls below -MinFreeMB). One or more
# processes per step share that step's DB copy. Run ONLY inside a granted ISC memory claim.
param(
  [string[]]$Steps = @('pw-icm','pw-noop','burst-icm','q4-icm'),
  [string]$Tag = 'c1',
  [int]$MinFreeMB = 3000,
  [string]$RunFlags = ''  # ordpath2: extra run-a4 switches, e.g. '-GcLog -ThreadSample' or '-CpuProf'
)
$ErrorActionPreference = 'Stop'
$Steps = @($Steps | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-ordpath2'
$base = 'C:\ai-work\testing\_test-runs\icm3-a4-main'  # ordpath2: kept base DB and plans, read only
$here = $PSScriptRoot
$bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$ledger = "$root\results\conc-$Tag.ndjson"
function Note($o) { Add-Content -LiteralPath $ledger -Value ($o | ConvertTo-Json -Compress -Depth 5) }
foreach ($step in $Steps) {
  $t0 = Get-Date
  $db = "$root\db\run-conc-$Tag-$step.db"
  Get-ChildItem -LiteralPath "$root\db" -Filter "run-conc-$Tag-$step.db*" -ErrorAction SilentlyContinue | Remove-Item -Force
  Copy-Item -LiteralPath "$base\db\p50.db" -Destination $db -Force
  foreach ($x in '-wal','-shm') { if (Test-Path -LiteralPath "$base\db\p50.db$x") { Copy-Item -LiteralPath "$base\db\p50.db$x" -Destination "$db$x" -Force } }
  $runs = switch ($step) {
    'pw-icm'    { @(@{ label="conc-$Tag-pw-icm"; arm='icm'; plan='p50-pw' }) }
    'pw-noop'   { @(@{ label="conc-$Tag-pw-noop"; arm='noop'; plan='p50-pw' }) }
    'pw-icm5'   { @(@{ label="conc-$Tag-pw-icm5"; arm='icm'; plan='p50-pw'; callbacks=5 }) }
    'pw-noop5'  { @(@{ label="conc-$Tag-pw-noop5"; arm='noop'; plan='p50-pw'; callbacks=5 }) }
  'pw-noopctx' { @(@{ label="conc-$Tag-pw-noopctx"; arm='noopctx'; plan='p50-pw' }) }
    'pw-noopret' { @(@{ label="conc-$Tag-pw-noopret"; arm='noopret'; plan='p50-pw' }) }
    'pw-noopret2' { @(@{ label="conc-$Tag-pw-noopret2"; arm='noopret2'; plan='p50-pw' }) }
    'pw-noopcv' { @(@{ label="conc-$Tag-pw-noopcv"; arm='noopcv'; plan='p50-pw' }) }
    'pw-noopheap' { @(@{ label="conc-$Tag-pw-noopheap"; arm='noop'; plan='p50-pw'; ballast='3.7' }) }  # ordpath2 Phase 3: empty owner + static ICM-shaped ballast
    'pw-mgmt'   { @(@{ label="conc-$Tag-pw-mgmt"; arm='icm'; plan='p50-pw'; config='mgmt' }) }  # ordpath2 Phase 3: prod with snapshots "management"
    'pw-noopchurn' { @(@{ label="conc-$Tag-pw-noopchurn"; arm='noop'; plan='p50-pw'; churn='1,50,200' }) }  # ordpath2 Phase 3: empty owner + medium-lived churn
    'burst-icm' { @(@{ label="conc-$Tag-burst-icm"; arm='icm'; plan='p50-burst-w2m' }) }
    'q4-icm'    { 0..3 | ForEach-Object { @{ label="conc-$Tag-q4-icm-$_"; arm='icm'; plan="p50-q$_-pw" } } }
    'q4-noop'   { 0..3 | ForEach-Object { @{ label="conc-$Tag-q4-noop-$_"; arm='noop'; plan="p50-q$_-pw" } } }
    'pw-lean'   { @(@{ label="conc-$Tag-pw-lean"; arm='icm'; plan='p50-pw'; config='lean' }) }
  'cold-icm'  { @(@{ label="conc-$Tag-cold-icm"; arm='icm'; plan='p50-cold-w2m' }) }
  'cold-noop' { @(@{ label="conc-$Tag-cold-noop"; arm='noop'; plan='p50-cold-w2m' }) }
    'q4-lean'   { 0..3 | ForEach-Object { @{ label="conc-$Tag-q4-lean-$_"; arm='icm'; plan="p50-q$_-pw"; config='lean' } } }
  }
  $procs = foreach ($r in $runs) {
    if ($r.ballast) { $env:A4_BALLAST_SCALE = $r.ballast } else { Remove-Item Env:A4_BALLAST_SCALE -ErrorAction SilentlyContinue }  # ordpath2 Phase 3
    if ($r.churn) { $env:A4_CHURN = $r.churn } else { Remove-Item Env:A4_CHURN -ErrorAction SilentlyContinue }
    $cmd = "& '$here\run-a4.ps1' -Label $($r.label) -Phase measure -Arm $($r.arm) -Plan '$base\plans\$($r.plan).json' -Database '$db' -Config $(if ($r.config) { $r.config } else { 'prod' }) -Callbacks $(if ($r.callbacks) { $r.callbacks } else { 0 }) $RunFlags"
    Start-Process pwsh -ArgumentList @('-NoProfile','-Command',$cmd) -RedirectStandardOutput "$root\results\launch-$($r.label).out" -RedirectStandardError "$root\results\launch-$($r.label).err" -WindowStyle Hidden -PassThru
  }
  $minFree = [int]::MaxValue; [long]$peakWS = 0; $stopped = $false
  $cpuBefore = [math]::Round((((Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 3).CounterSamples | Measure-Object CookedValue -Average).Average), 1); $cpuDuring = [Collections.Generic.List[double]]::new()  # ordpath2: machine load
  while (@($procs | Where-Object { -not $_.HasExited }).Count) {
    Start-Sleep -Seconds 3
    $cs = (Get-Counter '\Memory\Available MBytes','\Processor(_Total)\% Processor Time').CounterSamples; $avail = [int]$cs[0].CookedValue; $cpuDuring.Add($cs[1].CookedValue)
    $minFree = [Math]::Min($minFree, $avail)
    $bunProcs = Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.CommandLine -match 'a4-icm' -and $_.CommandLine -like "*$root\*" }
    $ws = ($bunProcs | ForEach-Object { (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).WorkingSet64 } | Measure-Object -Sum).Sum
    $peakWS = [Math]::Max([long]$peakWS, [long]$ws)
    if ($avail -lt $MinFreeMB) { $stopped = $true; $bunProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; break }
    if (((Get-Date) - $t0).TotalMinutes -gt 20) { $stopped = $true; $bunProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; break }
  }
  Start-Sleep -Seconds 2
  $results = foreach ($r in $runs) { (Get-ChildItem -LiteralPath $root -Filter "result-$($r.label)-measure-*.json" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1).FullName }
  # Core "inactive" notices created during this step (rows newer than the step start).
  $since = [DateTimeOffset]::new($t0).ToUnixTimeMilliseconds()
  $inactive = & $bun -e "const {Database}=require('bun:sqlite');const d=new Database(process.argv[1],{readonly:true});const r=d.query(`"select session_id s, count(*) n from session_message where time_created >= ? and data like '%Context management is inactive%' group by session_id`").all(Number(process.argv[2]));console.log(JSON.stringify({sessions:r.length,total:r.reduce((a,x)=>a+x.n,0)}))" $db $since 2>&1 | Out-String
  $cpuStats = $cpuDuring | Measure-Object -Average -Maximum
  Note ([ordered]@{ step=$step; tag=$Tag; started=$t0.ToString('o'); seconds=[int]((Get-Date)-$t0).TotalSeconds; machineCpuBeforePct=$cpuBefore; machineCpuMeanPct=[math]::Round([double]$cpuStats.Average,1); machineCpuMaxPct=[math]::Round([double]$cpuStats.Maximum,1); minFreeMB=$minFree; peakWSGB=[math]::Round($peakWS/1GB,2); stopped=$stopped; results=@($results); inactive=$inactive.Trim() })
  Get-ChildItem -LiteralPath "$root\db" -Filter "run-conc-$Tag-$step.db*" -ErrorAction SilentlyContinue | Remove-Item -Force
}
"conc batch $Tag done: $ledger"
