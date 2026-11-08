# Author: Partner-Opus 2026-11-06T05:05-06:00
# A4 gate batch: sequential timed runs for one or more sizes, each arm on its own fresh copy of the
# post-setup DB. Run ONLY inside a granted ISC timing/memory claim. Writes a batch ledger.
param(
  [Parameter(Mandatory)][string[]]$Sizes,          # e.g. g1k,g5k
  [string[]]$Steps = @('icm','noop','stock','v1','icm','v1','lean'),
  [string]$Tag = 'b1',
  [string]$PlanSuffix = '',                        # e.g. -live: plans\<size>-live.json for icm/lean/prof/plant/v1 steps
  [string]$PlanPrefix = '',                        # e.g. v1cold-: plans\v1cold-<size>.json (a two-turn cold-first-request plan)
  # How each run's database copy is made (copy-db.ps1): plain, cold (robocopy /J) or warm (copy plus one full read).
  # A step name ending -cold or -warm overrides it. v1 reads its replay state, not a database copy.
  [ValidateSet('plain','cold','warm')][string]$CopyMode = 'plain'
)
$ErrorActionPreference = 'Stop'
# pwsh -File passes "a,b" as one string; split comma lists here.
$Sizes = @($Sizes | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$Steps = @($Steps | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-main'
$here = $PSScriptRoot
$ledger = "$root\results\batch-$Tag.ndjson"
function Note($o) { Add-Content -LiteralPath $ledger -Value ($o | ConvertTo-Json -Compress -Depth 6) }
. "$here\copy-db.ps1"
$script:copy = $null
function Fresh($src, $dst) { $script:copy = Copy-RunDb $src $dst $script:mode }
foreach ($n in $Sizes) {
  $i = 0
  foreach ($step in $Steps) {
    $i++
    $t0 = Get-Date
    $load = (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average
    $free = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1)
    $label = "$n-$Tag-$step$i"
    $script:copy = $null
    $script:mode = if ($step -match '-(cold|warm)$') { $Matches[1] } else { $CopyMode }
    $step = $step -replace '-(cold|warm)$', ''
    $plan = "$PlanPrefix$n$PlanSuffix"
    try {
      # A trailing 5 (icm5, noop5, stock5): production-shaped five guarded context callbacks per request.
      $cbs = if ($step -match '^(icm|noop|noopctx|stock)5$') { 5 } else { 0 }
      $step = $step -replace '^(icm|noop|noopctx|stock)5$', '$1'
      switch -Regex ($step) {
        '^(icm|lean|noop|noopctx|prof|heap|plant-.+|own-.+)$' {
          $db = "$root\db\run-$label.db"; Fresh "$root\db\$n.db" $db
          $arm = if ($step -in 'noop','noopctx') { $step } else { 'icm' }
          $planFile = if ($step -in 'noop','noopctx') { "$root\plans\$n-noop.json" } else { "$root\plans\$plan.json" }
          $cfg = if ($step -eq 'lean') { 'lean' } else { 'prod' }
          $plant = if ($step -like 'plant-*') { $step.Substring(6) } else { '' }
          # own-<kind>-<hook>-<value>: a D3 timer calibration plant on ICM's own promise (run-a4.ps1 -OwnPlant).
          $ownPlant = if ($step -like 'own-*') { $p3 = $step.Substring(4) -split '-', 3; $hookName = @{ prerender = 'preRender'; project = 'project'; prepared = 'prepared'; floor = 'floor'; context = 'session.context' }[$p3[1]]; "$($p3[0]):${hookName}:$($p3[2])" } else { '' }
          $r = & "$here\run-a4.ps1" -Label $label -Phase measure -Arm $arm -Plan $planFile -Database $db -Config $cfg -Plant $plant -OwnPlant $ownPlant -CpuProf:($step -eq 'prof') -HeapProbe:($step -eq 'heap') -Callbacks $cbs 2>&1 | Out-String
        }
        '^stock$' {
          $db = "$root\db\run-$label.db"; Fresh "$root\db\$n-stock.db" $db
          $r = & "$here\run-a4.ps1" -Label $label -Phase measure -Arm stock -Plan "$root\plans\$n-stock.json" -Database $db -Callbacks $cbs 2>&1 | Out-String
        }
        '^v1$' {
          $r = & "$here\run-a4v1.ps1" -Label $n -Plan "$root\plans\$plan.json" -Source "$root\db\$n.db" -Stage measure -FlushMs 3000 2>&1 | Out-String
        }
      }
      $m = [regex]::Matches($r, 'A4(V1)?_RESULT (\S+)') | Select-Object -Last 1
      $result = if ($m) { $m.Groups[2].Value } else { (Get-ChildItem -LiteralPath $root -Filter "result-$label-*.json" | Sort-Object LastWriteTime | Select-Object -Last 1).FullName }
      Note ([ordered]@{ size=$n; step=$step; label=$label; plan=$plan; copy=$script:copy; started=$t0.ToString('o'); seconds=[int]((Get-Date)-$t0).TotalSeconds; cpuLoadBefore=$load; freeGB=$free; result=$result; tail=($r.Split("`n") | Select-Object -Last 3) -join ' | ' })
    } catch {
      Note ([ordered]@{ size=$n; step=$step; label=$label; started=$t0.ToString('o'); error=$_.Exception.Message })
    }
    # measured DB copies are disposable once the result exists
    Get-ChildItem -LiteralPath "$root\db" -Filter "run-$label.db*" -ErrorAction SilentlyContinue | Remove-Item -Force
  }
}
"batch $Tag done: $ledger"
