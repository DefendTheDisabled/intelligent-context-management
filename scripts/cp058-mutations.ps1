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

# ============================================================================================
# A DECLARED KNOWN-RED BASELINE (CP-ctx-058 L5b-ii)
# ============================================================================================
#
# The clean-tree green check above is correct and is NOT weakened here. But a branch can carry red
# leaves that are provably not its own — L5b-i(b2-ii) fixes inherited two from a CROSS-BRANCH
# input (`reset-integration`'s Appendix-H guard reads the SHARED project SPEC, which CP-ctx-061
# resynced to its own newer `reset.md`), and measured that landing's kills BY HAND against them.
#
# Hand-counting is the failure mode this script exists to remove, so the baseline becomes DECLARED
# instead: `-KnownRed`, or `knownRed` in the manifest. The declaration is checked for EXACT set
# equality on the clean tree — a missing declared leaf is as fatal as an undeclared red one:
#
#   - an EXTRA red leaf means the tree is dirtier than declared, and every count below would be
#     inflated by a failure that is not the mutation's;
#   - a MISSING declared leaf means the condition was repaired (or the declaration is stale), and
#     an over-broad baseline would then SUBTRACT a real kill and report survival.
#
# The second direction is the one that reads as good news, which is exactly why it aborts too. A
# kill is any failing leaf BEYOND the declared set, and the positive calibration must produce at
# least one such leaf — so the whole mutate -> run -> parse path is proven able to score against
# the baseline before any number is printed.
param(
    [Parameter(Mandatory = $true)][string]$Manifest,
    [int]$TestFloor = 4000,
    # Declared red leaves on the CLEAN tree. Prefer the manifest's `knownRed` (a UTF-8 JSON file
    # carries an em-dash in a test name reliably; a PowerShell command line does not).
    [string[]]$KnownRed = @()
)

# ============================================================================================
# CALIBRATION 5 — DECODE THE CHILD PROCESS AS UTF-8 (measured defect, not a precaution)
# ============================================================================================
#
# PowerShell decodes a native command's stdout using `[Console]::OutputEncoding`, which on this
# host is **ibm437**. Node emits UTF-8, so an em-dash leaves node as `E2 80 94` and arrives as
# three IBM437 characters — while the SAME name read from this script's own UTF-8 JSON manifest
# arrives as U+2014. The two can then never compare equal.
#
# ⚠ THIS IS A COMPARISON DEFECT, NOT A DISPLAY ONE, and that is why it is worth a line here. The
# mojibake can round-trip visually to the same console, so `Write-Host` shows a clean em-dash on
# both sides while `-eq` is false — measured: declared `U+2014`, observed mismatched, `equal:
# False`. Every consumer of a test NAME is affected, so `expectKills` containing any non-ASCII
# character was silently OFF TARGET, scoring a real kill as a miss. Test names in this suite
# routinely carry em-dashes.
#
# Joining the four calibrations above it: each exists because a plausible-looking run reported a
# number that was not a measurement.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$script:LastTail = ""

function Invoke-Suite {
    # Forced TAP (calibration 1). Mirrors package.json's `test` script exactly, plus the reporter.
    $out = & node --import tsx --import ./tests/xdg-isolate.mjs --test --test-reporter=tap "tests/*.test.ts" 2>&1 | Out-String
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
# Parameter wins; the manifest is the durable home. `@()` on an absent property, never $null.
$declaredRed = @(if ($KnownRed.Count -gt 0) { $KnownRed } elseif ($spec.knownRed) { $spec.knownRed } else { @() })
$declaredRed = @($declaredRed | Sort-Object -Unique)
Write-Host ("Manifest: {0}  ({1} mutations)" -f $spec.landing, $mutations.Count)
if ($declaredRed.Count -gt 0) {
    Write-Host ("Declared known-red baseline ({0} leaf/leaves):" -f $declaredRed.Count)
    foreach ($n in $declaredRed) { Write-Host "  ! $n" }
}
Write-Host ""

# A kill is a failing leaf BEYOND the declared baseline. Exact string identity, not containment:
# the baseline names whole leaves, and a substring rule would silently absorb a real kill whose
# name happened to extend a declared one.
function Get-Kills {
    param($Result)
    return @($Result.Leaves | Where-Object { $declaredRed -notcontains $_ })
}

Write-Host "=== CALIBRATION 1/2 - confusable negative (clean tree) ==="
$clean = Invoke-Suite
Write-Host ("  tests={0} leaves={1} reportedFail={2} exit={3}" -f $clean.Tests, $clean.Leaves.Count, $clean.ReportedFail, $clean.Exit)
if ($clean.Tests -lt $TestFloor) {
    Write-Host "--- captured tail (why the parse failed) ---"; Write-Host $script:LastTail
    throw "ABORT: suite did not run or was not parsed (tests=$($clean.Tests) < $TestFloor)."
}
# EXACT SET EQUALITY, checked in both directions and reported as the difference rather than as a
# bare count. Either direction invalidates every number below (see the header).
$unexpectedRed = @($clean.Leaves | Where-Object { $declaredRed -notcontains $_ })
$missingRed = @($declaredRed | Where-Object { $clean.Leaves -notcontains $_ })
if ($unexpectedRed.Count -gt 0 -or $missingRed.Count -gt 0) {
    foreach ($n in $unexpectedRed) { Write-Host "  UNDECLARED RED LEAF: $n" }
    foreach ($n in $missingRed) { Write-Host "  DECLARED RED LEAF NOT OBSERVED (repaired, or the declaration is stale): $n" }
    throw "ABORT: clean tree does not match the declared known-red baseline (undeclared=$($unexpectedRed.Count) missing=$($missingRed.Count))."
}
if ($clean.ReportedFail -ne $declaredRed.Count) {
    throw "ABORT: reported fail count ($($clean.ReportedFail)) disagrees with the declared baseline ($($declaredRed.Count)) - the cross-check does not corroborate the leaf parse."
}
Write-Host ("  clean tree matches the declared baseline exactly; kills = leaves beyond {0}." -f $declaredRed.Count)

Write-Host "=== CALIBRATION 2/2 - positive case (first mutation must be DETECTED) ==="
$probe = Set-Mutation -Rel $mutations[0].file -Find $mutations[0].find -Replace $mutations[0].replace
try { $pos = Invoke-Suite } finally { Restore-Mutation $probe }
$posKills = Get-Kills $pos
Write-Host ("  tests={0} leaves={1} kills={2} reportedFail={3} exit={4}" -f $pos.Tests, $pos.Leaves.Count, $posKills.Count, $pos.ReportedFail, $pos.Exit)
# Scored THROUGH the baseline, so the whole mutate -> run -> parse -> subtract path is what gets
# calibrated — not merely the parser's ability to see a `not ok`.
if ($posKills.Count -lt 1) { throw "ABORT: the harness cannot score a failure it provoked ABOVE the declared baseline." }
if ($pos.Exit -eq 0) { throw "ABORT: leaves parsed but exit status says success - the cross-check disagrees." }
Write-Host "  CALIBRATED.`n"

$results = @()
foreach ($mu in $mutations) {
    Write-Host ("=== {0} - {1} ===" -f $mu.id, $mu.description)
    $h = Set-Mutation -Rel $mu.file -Find $mu.find -Replace $mu.replace
    try { $r = Invoke-Suite } finally { Restore-Mutation $h }

    # Scored against the DECLARED baseline, so an inherited red leaf can never be counted as this
    # mutation's kill. `$r.Leaves` is still reported alongside, because the two numbers differing
    # is itself the evidence that the baseline is doing work.
    $kills = Get-Kills $r

    # Did it kill what it was AIMED at? "N killed" is not the same claim as "the right N".
    $expected = @($mu.expectKills)
    # LITERAL containment, deliberately NOT `-like`. In a `-like` pattern the BACKTICK is an escape
    # character, so an expected-kill string containing `` `unknown` `` (test names here routinely
    # quote identifiers that way) silently loses its backticks and then fails to match a test name
    # that has them. That produced a false "off target" on a mutation whose named victim is visibly
    # in the kill list — an instrument reporting a miss it did not have.
    $matched = @($expected | Where-Object { $e = $_; $kills | Where-Object { $_.Contains($e) } })
    $onTarget = ($expected.Count -eq 0) -or ($matched.Count -eq $expected.Count)

    Write-Host ("  killed={0} (redLeaves={1}) onTarget={2} exit={3}" -f $kills.Count, $r.Leaves.Count, $onTarget, $r.Exit)
    foreach ($n in $kills) { Write-Host "    - $n" }
    if (-not $onTarget) {
        foreach ($e in $expected) {
            if (-not ($kills | Where-Object { $_.Contains($e) })) { Write-Host "    MISSING EXPECTED KILL: $e" }
        }
    }
    # A declared leaf that DISAPPEARS under a mutation is a finding, not a kill: the mutation
    # perturbed the inherited condition rather than the behaviour under test.
    $vanished = @($declaredRed | Where-Object { $r.Leaves -notcontains $_ })
    foreach ($n in $vanished) { Write-Host "    ⚠ DECLARED RED LEAF WENT GREEN UNDER THIS MUTATION: $n" }
    $results += [pscustomobject]@{ Id = $mu.id; Killed = $kills.Count; OnTarget = $onTarget; Type = $mu.type }
}

Write-Host "`n=== TABLE ==="
$results | ForEach-Object { "{0}  killed={1}  onTarget={2}  type={3}" -f $_.Id, $_.Killed, $_.OnTarget, $_.Type }
$survivors = @($results | Where-Object { $_.Killed -eq 0 })
$offTarget = @($results | Where-Object { -not $_.OnTarget })
if ($survivors.Count -gt 0) { Write-Host "`nSURVIVORS (undetected):"; $survivors | ForEach-Object { Write-Host "  $($_.Id)" } }
if ($offTarget.Count -gt 0) { Write-Host "`nOFF TARGET (killed something, but not what was aimed at):"; $offTarget | ForEach-Object { Write-Host "  $($_.Id)" } }
if ($survivors.Count -eq 0 -and $offTarget.Count -eq 0) { Write-Host "`nNothing survived; every mutation killed its named target." }
