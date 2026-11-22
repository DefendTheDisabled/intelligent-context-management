# Author: Partner-Opus 2026-11-06T07:16-06:00
# A4 concurrency batch: P50 population runs, each on a fresh copy of db\p50.db, with a memory
# watchdog (stops the run if system available memory falls below -MinFreeMB). One or more
# processes per step share that step's DB copy. Run ONLY inside a granted ISC memory claim.
param(
  [string[]]$Steps = @('pw-icm','pw-noop','burst-icm','q4-icm'),
  [string]$Tag = 'c1',
  [int]$MinFreeMB = 3000,
  # How each step's database copy is made (copy-db.ps1): plain, cold (robocopy /J) or warm (copy plus one full read).
  # A step name ending -cold or -warm overrides it.
  [ValidateSet('plain','cold','warm')][string]$CopyMode = 'plain',
  # Final cold scope: per-own-hook loop pass counts in every run (run-a4.ps1 -Passes).
  [switch]$Passes
)
$ErrorActionPreference = 'Stop'
$Steps = @($Steps | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-main'
$here = $PSScriptRoot
$bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$ledger = "$root\results\conc-$Tag.ndjson"
. "$here\copy-db.ps1"
function Note($o) { Add-Content -LiteralPath $ledger -Value ($o | ConvertTo-Json -Compress -Depth 6) }
foreach ($step in $Steps) {
  $t0 = Get-Date
  $db = "$root\db\run-conc-$Tag-$step.db"
  $mode = if ($step -match '-(cold|warm)$') { $Matches[1] } else { $CopyMode }
  $kind = $step -replace '-(cold|warm)$', ''

  $runs = switch ($kind) {
    'pw-icm'    { @(@{ label="conc-$Tag-pw-icm"; arm='icm'; plan='p50-pw' }) }
    'pw-noop'   { @(@{ label="conc-$Tag-pw-noop"; arm='noop'; plan='p50-pw' }) }
    'pw-icm5'   { @(@{ label="conc-$Tag-pw-icm5"; arm='icm'; plan='p50-pw'; callbacks=5 }) }
    'pw-noop5'  { @(@{ label="conc-$Tag-pw-noop5"; arm='noop'; plan='p50-pw'; callbacks=5 }) }
  'pw-noopctx' { @(@{ label="conc-$Tag-pw-noopctx"; arm='noopctx'; plan='p50-pw' }) }
    'burst-icm' { @(@{ label="conc-$Tag-burst-icm"; arm='icm'; plan='p50-burst-w2m' }) }
    'burst-noop' { @(@{ label="conc-$Tag-burst-noop"; arm='noop'; plan='p50-burst-w2m' }) }
  # W4: closed-loop burst (a turn starts after the previous turn's end plus a think time; plan concurrent.closedLoop).
  'burst-icm-cl' { @(@{ label="conc-$Tag-burst-icm-cl"; arm='icm'; plan='p50-burst-w2m-cl' }) }
  'burst-noop-cl' { @(@{ label="conc-$Tag-burst-noop-cl"; arm='noop'; plan='p50-burst-w2m-cl' }) }
    'burst-icm-prof' { @(@{ label="conc-$Tag-burst-icm-prof"; arm='icm'; plan='p50-burst-w2m'; window='5:4,20:4,40:4' }) }
    'burst-icm-ballast' { @(@{ label="conc-$Tag-burst-icm-ballast"; arm='icm'; plan='p50-burst-w2m'; ballast=420 }) }
    'burst-icm-ballast180' { @(@{ label="conc-$Tag-burst-icm-ballast180"; arm='icm'; plan='p50-burst-w2m'; ballast=180 }) }
    'burst-icm-prof2' { @(@{ label="conc-$Tag-burst-icm-prof2"; arm='icm'; plan='p50-burst-w2m'; window='12:4,27:4,42:4' }) }
    'q4-icm'    { 0..3 | ForEach-Object { @{ label="conc-$Tag-q4-icm-$_"; arm='icm'; plan="p50-q$_-pw" } } }
    'q4-noop'   { 0..3 | ForEach-Object { @{ label="conc-$Tag-q4-noop-$_"; arm='noop'; plan="p50-q$_-pw" } } }
    'pw-lean'   { @(@{ label="conc-$Tag-pw-lean"; arm='icm'; plan='p50-pw'; config='lean' }) }
  # snapshots "management" (icm.mgmt.jsonc; debug unchanged) beside production "all" for Sean's scale-default decision.
  'pw-icm-mgmt' { @(@{ label="conc-$Tag-pw-icm-mgmt"; arm='icm'; plan='p50-pw'; config='mgmt' }) }
  'burst-icm-mgmt' { @(@{ label="conc-$Tag-burst-icm-mgmt"; arm='icm'; plan='p50-burst-w2m'; config='mgmt' }) }
  'burst-icm-cl-mgmt' { @(@{ label="conc-$Tag-burst-icm-cl-mgmt"; arm='icm'; plan='p50-burst-w2m-cl'; config='mgmt' }) }
  'cold-icm'  { @(@{ label="conc-$Tag-cold-icm"; arm='icm'; plan='p50-cold-w2m' }) }
  'cold-noop' { @(@{ label="conc-$Tag-cold-noop"; arm='noop'; plan='p50-cold-w2m' }) }
    'q4-lean'   { 0..3 | ForEach-Object { @{ label="conc-$Tag-q4-lean-$_"; arm='icm'; plan="p50-q$_-pw"; config='lean' } } }
  # 100-session (director 2026-11-07): db\p100.db (p50 plus ses_a4_p100_50..99). Rate step 5/10/15/20 req/s in one
  # process (plan concurrent.steps); a management mix at today's limits and with both limits raised; calibration of the
  # main-thread CPU sampler with a planted busy-wait (5 p50 sessions).
  'p100-noop' { @(@{ label="conc-$Tag-p100-noop"; arm='noop'; plan='p100-rate'; db='p100' }) }
  'p100-icm'  { @(@{ label="conc-$Tag-p100-icm"; arm='icm'; plan='p100-rate'; db='p100' }) }
  'p100-near-icm-mgmt' { @(@{ label="conc-$Tag-p100-near-icm-mgmt"; arm='icm'; plan='p100-near'; db='p100'; config='mgmt' }) }
  'p100-near-icm' { @(@{ label="conc-$Tag-p100-near-icm"; arm='icm'; plan='p100-near'; db='p100' }) }
  'p100-near-noop-prof' { @(@{ label="conc-$Tag-p100-near-noop-prof"; arm='noop'; plan='p100-near'; db='p100'; window='40:4,80:4' }) }
  'p100-near-icm-prof' { @(@{ label="conc-$Tag-p100-near-icm-prof"; arm='icm'; plan='p100-near'; db='p100'; window='40:4,80:4' }) }
  'p100mix-icm' { @(@{ label="conc-$Tag-p100mix-icm"; arm='icm'; plan='p100-mix'; db='p100' }) }
  'p100mix-icm-raised' { @(@{ label="conc-$Tag-p100mix-icm-raised"; arm='icm'; plan='p100-mix'; db='p100'; pool=8192; ceiling=8192 }) }
  'p100mix5-icm' { @(@{ label="conc-$Tag-p100mix5-icm"; arm='icm'; plan='p100-mix5'; db='p100' }) }
  'p100mix5-icm-raised' { @(@{ label="conc-$Tag-p100mix5-icm-raised"; arm='icm'; plan='p100-mix5'; db='p100'; pool=8192; ceiling=8192 }) }
  # Gap Phase 2 re-measure (director 2026-11-08): the 100-session burst on the REAL p100.db, and on fix4's population
  # (p50.db under the 100-session plan: 50 seeded sessions plus 50 the harness creates empty; allowMissing), each with
  # the empty-hook owner; the 2M-window rate step on p100.db.
  'p100-burst-icm' { @(@{ label="conc-$Tag-$step"; arm='icm'; plan='p100-burst'; db='p100' }) }
  'p100-burst-noop' { @(@{ label="conc-$Tag-$step"; arm='noop'; plan='p100-burst'; db='p100' }) }
  'p100-burst-icm-prof' { @(@{ label="conc-$Tag-$step"; arm='icm'; plan='p100-burst'; db='p100'; window='20:4,60:4' }) }
  'fx4-burst-icm' { @(@{ label="conc-$Tag-$step"; arm='icm'; plan='p100-burst'; db='p50'; allowMissing=1 }) }
  'fx4-burst-noop' { @(@{ label="conc-$Tag-$step"; arm='noop'; plan='p100-burst'; db='p50'; allowMissing=1 }) }
  'p100-icm-2m' { @(@{ label="conc-$Tag-$step"; arm='icm'; plan='p100-rate2m'; db='p100' }) }
  'p100-noop-2m' { @(@{ label="conc-$Tag-$step"; arm='noop'; plan='p100-rate2m'; db='p100' }) }
  'p50-rate-noop' { @(@{ label="conc-$Tag-p50-rate-noop"; arm='noop'; plan='p50-rate' }) }
  'p50-rate-icm' { @(@{ label="conc-$Tag-p50-rate-icm"; arm='icm'; plan='p50-rate' }) }
  'cal-main0' { @(@{ label="conc-$Tag-cal-main0"; arm='noop'; plan='p50-cal' }) }
  'cal-main30' { @(@{ label="conc-$Tag-cal-main30"; arm='noop'; plan='p50-cal'; plant='busy:30:100' }) }
  }
  # A switch returning one hashtable unrolls it, so `$runs[0]` indexed the hashtable (key 0, $null) and every step
  # silently fell back to p50 (owns re-test, outer 473802a0). `@($runs)[0]` is the first run in either shape.
  $first = @($runs)[0]
  $src = if ($first.db) { $first.db } else { 'p50' }
  # The named database must hold every session the plan names (checked on the source, so the copy's cache state
  # is untouched); the copy is verified against it (copy-db.ps1: hash for plain/warm, size for cold).
  $planIds = @((Get-Content -LiteralPath "$root\plans\$($first.plan).json" -Raw | ConvertFrom-Json).sessions | ForEach-Object { $_.id })
  $idsFile = "$root\results\plan-ids-$Tag-$step.json"; Set-Content -LiteralPath $idsFile -Value ($planIds | ConvertTo-Json -Compress -AsArray)
  $present = & $bun -e "const {Database}=require('bun:sqlite');const fs=require('fs');const d=new Database(process.argv[1],{readonly:true});process.on('exit',()=>d.close(true));const ids=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));let n=0;for(const id of ids){if(d.query('select 1 from session_message where session_id=? limit 1').get(id))n++};console.log(n)" "$root\db\$src.db" $idsFile 2>&1 | Out-String
  if ([int]$present.Trim() -ne $planIds.Count -and -not $first.allowMissing) { throw "step ${step}: $src.db holds $($present.Trim()) of the plan's $($planIds.Count) sessions" }
  $copy = Copy-RunDb "$root\db\$src.db" $db $mode
  $srcHash = $copy.sourceSha256
  $procs = foreach ($r in $runs) {
    $cmd = "& '$here\run-a4.ps1' -Label $($r.label) -Phase measure -Arm $($r.arm) -Plan '$root\plans\$($r.plan).json' -Database '$db' -Config $(if ($r.config) { $r.config } else { 'prod' }) -Callbacks $(if ($r.callbacks) { $r.callbacks } else { 0 })$(if ($r.window) { " -ProfileWindow '$($r.window)'" } else { '' })$(if ($r.plant) { " -MainPlant $($r.plant)" } else { '' })$(if ($r.pool) { " -PoolBudgetMb $($r.pool)" } else { '' })$(if ($r.ballast) { " -BallastMb $($r.ballast)" } else { '' })$(if ($r.ceiling) { " -RetentionCeilingMb $($r.ceiling)" } else { '' })$(if ($Passes) { ' -Passes' } else { '' })"
    Start-Process pwsh -ArgumentList @('-NoProfile','-Command',$cmd) -RedirectStandardOutput "$root\results\launch-$($r.label).out" -RedirectStandardError "$root\results\launch-$($r.label).err" -WindowStyle Hidden -PassThru
  }
  $minFree = [int]::MaxValue; [long]$peakWS = 0; $stopped = $false
  while (@($procs | Where-Object { -not $_.HasExited }).Count) {
    Start-Sleep -Seconds 3
    $avail = [int](Get-Counter '\Memory\Available MBytes').CounterSamples[0].CookedValue
    $minFree = [Math]::Min($minFree, $avail)
    $bunProcs = Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.CommandLine -match 'a4-icm' }
    $ws = ($bunProcs | ForEach-Object { (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).WorkingSet64 } | Measure-Object -Sum).Sum
    $peakWS = [Math]::Max([long]$peakWS, [long]$ws)
    if ($avail -lt $MinFreeMB) { $stopped = $true; $bunProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; break }
    if (((Get-Date) - $t0).TotalMinutes -gt 35) { $stopped = $true; $bunProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; break }
  }
  Start-Sleep -Seconds 2
  $results = foreach ($r in $runs) { (Get-ChildItem -LiteralPath $root -Filter "result-$($r.label)-measure-*.json" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1).FullName }
  # Core "inactive" notices created during this step (rows newer than the step start).
  $since = [DateTimeOffset]::new($t0).ToUnixTimeMilliseconds()
  $inactive = & $bun -e "const {Database}=require('bun:sqlite');const d=new Database(process.argv[1],{readonly:true});process.on('exit',()=>d.close(true));const r=d.query(`"select session_id s, count(*) n from session_message where time_created >= ? and data like '%Context management is inactive%' group by session_id`").all(Number(process.argv[2]));console.log(JSON.stringify({sessions:r.length,total:r.reduce((a,x)=>a+x.n,0)}))" $db $since 2>&1 | Out-String
  Note ([ordered]@{ step=$step; tag=$Tag; db=$src; dbSha256=$srcHash; planSessions=$planIds.Count; presentSessions=[int]$present.Trim(); copy=$copy; started=$t0.ToString('o'); seconds=[int]((Get-Date)-$t0).TotalSeconds; minFreeMB=$minFree; peakWSGB=[math]::Round($peakWS/1GB,2); stopped=$stopped; results=@($results); inactive=$inactive.Trim() })
  Get-ChildItem -LiteralPath "$root\db" -Filter "run-conc-$Tag-$step.db*" -ErrorAction SilentlyContinue | Remove-Item -Force
}
"conc batch $Tag done: $ledger"
