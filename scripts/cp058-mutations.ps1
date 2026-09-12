# CP-ctx-058 — THE mutation-survival harness. One home, driven by a per-landing manifest.
#
# ============================================================================================
# WHY THIS IS SINGLE-HOMED
# ============================================================================================
#
# Three landings rebuilt this script from scratch and three landings re-hit the SAME defect: a
# negative control that cannot detect the phenomenon it controls for, so it is perfectly satisfied
# by the phenomenon's absence and prints zeros that read as survival. Rebuilding it per landing
# means re-earning every calibration from scratch, and the calibrations are the only reason the
# output means anything. So: one script, one manifest per landing.
#
#   pwsh -File scripts/cp058-mutations.ps1 -Manifest scripts/mutations/cp058-l4b.json
#
# ============================================================================================
# THE FOUR CALIBRATIONS THIS SCRIPT ALREADY PAID FOR — DO NOT REMOVE THEM
# ============================================================================================
#
#  1. FORCED TAP. `npm test` pipes through node's SPEC reporter, which reports a failure as `✖`.
#     A parser looking for TAP's `not ok` then matches nothing, ever, and every run reads clean.
#  2. A TEST-COUNT FLOOR. "0 failures" and "the suite never ran" are the same bytes. The floor is
#     what separates them, so a parse failure aborts instead of reporting.
#  3. NEWLINE-AGNOSTIC TARGETS. A CRLF pattern against an LF checkout finds nothing, making every
#     mutation a silent no-op that scores as survival.
#  4. A CAPTURED-TAIL DUMP on a parse failure, so the cause is visible rather than inferred.
#
# ============================================================================================
# LEAFHOOD COMES FROM THE TAP RECORD TYPE, NOT FROM INDENTATION
# ============================================================================================
#
# The superseded harness treated an indented `not ok` as a leaf and a flush-left one as a suite
# wrapper. Both halves are wrong: a failing TOP-LEVEL `it()` is flush-left and was scored 0, and a
# failing leaf inside nested `describe`s is indented at every level, so its wrappers were counted
# too and one failure scored 2.
#
# node emits a YAML block after each result carrying `type: 'test'` or `type: 'suite'`. THAT is the
# discriminator, at any nesting depth, and it is what this script reads. Exit status and the `#
# fail` summary are cross-checks: they must agree that failures exist when leaves were found.

param(
    [Parameter(Mandatory = $true)][string]$Manifest,
    [int]$TestFloor = 4000
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$script:LastTail = ""

function Invoke-Suite {
    # Forced TAP (calibration 1). Mirrors package.json's `test` script exactly, plus the reporter.
    $out = & node --import ./tests/xdg-isolate.mjs --import tsx --test --test-reporter=tap "tests/*.test.ts" 2>&1 | Out-String
    $exit = $LASTEXITCODE

    # The summary line ends after its number, which is what distinguishes it from a test NAME
    # containing "tests 12". Take the last such line: the summary trails every subtest.
    $tests = 0
    $m = [regex]::Matches($out, '(?m)^\D{0,4}tests[ \t]+(\d+)[ \t]*\r?$')
    if ($m.Count -gt 0) { $tests = [int]$m[$m.Count - 1].Groups[1].Value }

    $reportedFail = 0
    $mf = [regex]::Matches($out, '(?m)^\D{0,4}fail[ \t]+(\d+)[ \t]*\r?$')
    if ($mf.Count -gt 0) { $reportedFail = [int]$mf[$mf.Count - 1].Groups[1].Value }

    # LEAF DETECTION BY RECORD TYPE. For each `not ok`, look ahead to the first `type:` in its YAML
    # block; count it only when that type is 'test'. Depth-independent by construction.
    $lines = $out -split "`r?`n"
    $leaves = @()
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $nm = [regex]::Match($lines[$i], '^\s*not ok \d+ - (.+?)\s*$')
        if (-not $nm.Success) { continue }
        $name = $nm.Groups[1].Value
        for ($j = $i + 1; $j -lt [Math]::Min($i + 12, $lines.Count); $j++) {
            $tm = [regex]::Match($lines[$j], "^\s*type:\s*'([a-z]+)'")
            if ($tm.Success) {
                if ($tm.Groups[1].Value -eq "test") { $leaves += $name }
                break
            }
            if ($lines[$j] -match '^\s*(not )?ok \d+ - ') { break }  # no YAML block at all
        }
    }

    if ($tests -eq 0) { $script:LastTail = (($lines | Select-Object -Last 25) -join "`n") }
    return [pscustomobject]@{
        Tests        = $tests
        ReportedFail = $reportedFail
        Exit         = $exit
        Leaves       = @($leaves | Sort-Object -Unique)
    }
}

function Set-Mutation {
    param([string]$Rel, [string]$Find, [string]$Replace)
    $path = Join-Path $Root $Rel
    $original = [IO.File]::ReadAllText($path)
    # Calibration 3: rewrite the pattern into whatever the file actually uses.
    $nl = if ($original.Contains("`r`n")) { "`r`n" } else { "`n" }
    $findNl = $Find.Replace("`r`n", "`n").Replace("`n", $nl)
    $replNl = $Replace.Replace("`r`n", "`n").Replace("`n", $nl)
    if (-not $original.Contains($findNl)) { throw "MUTATION TARGET NOT FOUND in ${Rel}:`n$Find" }
    [IO.File]::WriteAllText($path, $original.Replace($findNl, $replNl))
    return @{ Path = $path; Original = $original }
}

function Restore-Mutation {
    param($Handle)
    [IO.File]::WriteAllText($Handle.Path, $Handle.Original)
    if ([IO.File]::ReadAllText($Handle.Path) -ne $Handle.Original) { throw "RESTORE FAILED: $($Handle.Path)" }
}

$spec = Get-Content -Raw -LiteralPath (Join-Path $Root $Manifest) | ConvertFrom-Json
$mutations = $spec.mutations
if (-not $mutations -or $mutations.Count -lt 1) { throw "Manifest has no mutations: $Manifest" }
Write-Host ("Manifest: {0}  ({1} mutations)`n" -f $spec.landing, $mutations.Count)

Write-Host "=== CALIBRATION 1/2 - confusable negative (clean tree) ==="
$clean = Invoke-Suite
Write-Host ("  tests={0} leaves={1} reportedFail={2} exit={3}" -f $clean.Tests, $clean.Leaves.Count, $clean.ReportedFail, $clean.Exit)
if ($clean.Tests -lt $TestFloor) {
    Write-Host "--- captured tail (why the parse failed) ---"; Write-Host $script:LastTail
    throw "ABORT: suite did not run or was not parsed (tests=$($clean.Tests) < $TestFloor)."
}
if ($clean.Leaves.Count -ne 0 -or $clean.ReportedFail -ne 0) { throw "ABORT: clean tree is not green." }

Write-Host "=== CALIBRATION 2/2 - positive case (first mutation must be DETECTED) ==="
$probe = Set-Mutation -Rel $mutations[0].file -Find $mutations[0].find -Replace $mutations[0].replace
try { $pos = Invoke-Suite } finally { Restore-Mutation $probe }
Write-Host ("  tests={0} leaves={1} reportedFail={2} exit={3}" -f $pos.Tests, $pos.Leaves.Count, $pos.ReportedFail, $pos.Exit)
if ($pos.Leaves.Count -lt 1) { throw "ABORT: the harness cannot parse a failure it provoked." }
if ($pos.Exit -eq 0) { throw "ABORT: leaves parsed but exit status says success - the cross-check disagrees." }
Write-Host "  CALIBRATED.`n"

$results = @()
foreach ($mu in $mutations) {
    Write-Host ("=== {0} - {1} ===" -f $mu.id, $mu.description)
    $h = Set-Mutation -Rel $mu.file -Find $mu.find -Replace $mu.replace
    try { $r = Invoke-Suite } finally { Restore-Mutation $h }

    # Did it kill what it was AIMED at? "N killed" is not the same claim as "the right N".
    $expected = @($mu.expectKills)
    # LITERAL containment, deliberately NOT `-like`. In a `-like` pattern the BACKTICK is an escape
    # character, so an expected-kill string containing `` `unknown` `` (test names here routinely
    # quote identifiers that way) silently loses its backticks and then fails to match a test name
    # that has them. That produced a false "off target" on a mutation whose named victim is visibly
    # in the kill list — an instrument reporting a miss it did not have.
    $matched = @($expected | Where-Object { $e = $_; $r.Leaves | Where-Object { $_.Contains($e) } })
    $onTarget = ($expected.Count -eq 0) -or ($matched.Count -eq $expected.Count)

    Write-Host ("  killed={0} onTarget={1} exit={2}" -f $r.Leaves.Count, $onTarget, $r.Exit)
    foreach ($n in $r.Leaves) { Write-Host "    - $n" }
    if (-not $onTarget) {
        foreach ($e in $expected) {
            if (-not ($r.Leaves | Where-Object { $_.Contains($e) })) { Write-Host "    MISSING EXPECTED KILL: $e" }
        }
    }
    $results += [pscustomobject]@{ Id = $mu.id; Killed = $r.Leaves.Count; OnTarget = $onTarget; Type = $mu.type }
}

Write-Host "`n=== TABLE ==="
$results | ForEach-Object { "{0}  killed={1}  onTarget={2}  type={3}" -f $_.Id, $_.Killed, $_.OnTarget, $_.Type }
$survivors = @($results | Where-Object { $_.Killed -eq 0 })
$offTarget = @($results | Where-Object { -not $_.OnTarget })
if ($survivors.Count -gt 0) { Write-Host "`nSURVIVORS (undetected):"; $survivors | ForEach-Object { Write-Host "  $($_.Id)" } }
if ($offTarget.Count -gt 0) { Write-Host "`nOFF TARGET (killed something, but not what was aimed at):"; $offTarget | ForEach-Object { Write-Host "  $($_.Id)" } }
if ($survivors.Count -eq 0 -and $offTarget.Count -eq 0) { Write-Host "`nNothing survived; every mutation killed its named target." }
