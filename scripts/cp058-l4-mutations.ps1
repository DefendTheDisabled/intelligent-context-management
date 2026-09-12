# CP-ctx-058 L4 — mutation-survival harness (gate 4).
#
# CALIBRATED BEFORE IT REPORTS, because §7.11/§7.12/§7.13 each record the same lesson in a new
# form: a harness that cannot parse a failure, or cannot tell "clean" from "never ran", prints
# zeros that read exactly like survival. So before any mutation is scored this runs:
#
#   - a CONFUSABLE NEGATIVE: the clean tree, which must parse 0 failures AND prove the suite
#     actually executed by reporting at least $TestFloor tests;
#   - a POSITIVE CASE: one mutation known to break a named test, which must parse >= 1 failure.
#
# If either calibration fails the script ABORTS rather than printing a table.
#
# LEAF-COUNTED. node's TAP output nests subtests under their suite, so a top-level `not ok` is a
# SUITE WRAPPER and an indented one is a real test. Counting wrappers is what inflated §7.12's
# table. Leaves are matched structurally (leading whitespace) rather than by describe-name, which
# also sidesteps the em-dash extraction mismatch §7.11 left as a residual.

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$TestFloor = 4000

function Invoke-Suite {
    # FORCE TAP (§7.13). `npm test` pipes through node's SPEC reporter, which reports a failure as
    # `✖ name` — so a parser looking for TAP's `not ok` matches nothing, ever, and reports every
    # run as clean. That is not a theoretical risk: it is what this harness did on its first three
    # runs, and only the POSITIVE calibration caught it, because a negative control that cannot
    # parse a failure is perfectly satisfied by a clean tree.
    $out = & node --import ./tests/xdg-isolate.mjs --import tsx --test --test-reporter=tap "tests/*.test.ts" 2>&1 | Out-String
    $tests = 0
    # Deliberately UNANCHORED and glyph-free. The reporter prefixes its summary with `ℹ`, and
    # every attempt in this session to match that glyph or anchor around it returned empty — which
    # is the failure mode this harness exists to refuse. Match the plain ASCII that must be there.
    # The summary line is `<glyph> tests <n>` and NOTHING follows the number, which is what
    # separates it from a test NAME that happens to contain "tests 12". Take the LAST such line:
    # the summary is emitted at the end, after every subtest.
    $summary = [regex]::Matches($out, '(?m)^\D{0,4}tests[ \t]+(\d+)[ \t]*\r?$')
    if ($summary.Count -gt 0) { $tests = [int]$summary[$summary.Count - 1].Groups[1].Value }
    if ($tests -eq 0) {
        # Show what was actually captured, so a parse failure can never be mistaken for a result.
        $script:LastRawSample = ($out -split "`n" | Select-Object -Last 25) -join "`n"
    }
    # Leaves only: a real test is indented beneath its suite wrapper.
    $leaves = ([regex]::Matches($out, '(?m)^[ \t]+not ok \d+ - (.+)$'))
    $names = @($leaves | ForEach-Object { $_.Groups[1].Value.Trim() } | Sort-Object -Unique)
    return [pscustomobject]@{ Tests = $tests; Failed = $names.Count; Names = $names }
}

function Set-Mutation {
    param([string]$Rel, [string]$Find, [string]$Replace)
    $path = Join-Path $Root $Rel
    $original = [IO.File]::ReadAllText($path)
    # NEWLINE-AGNOSTIC. A CRLF-vs-LF checkout difference must not read as "this mutation is not
    # applicable" — that is a silent no-op dressed as a measurement, and it would score as
    # survival. Rewrite the pattern into whatever the file actually uses.
    $nl = if ($original.Contains("`r`n")) { "`r`n" } else { "`n" }
    $findNl = $Find.Replace("`r`n", "`n").Replace("`n", $nl)
    $replNl = $Replace.Replace("`r`n", "`n").Replace("`n", $nl)
    if (-not $original.Contains($findNl)) { throw "MUTATION TARGET NOT FOUND in ${Rel}: $Find" }
    [IO.File]::WriteAllText($path, $original.Replace($findNl, $replNl))
    return @{ Path = $path; Original = $original }
}

function Restore-Mutation {
    param($Handle)
    [IO.File]::WriteAllText($Handle.Path, $Handle.Original)
    if ([IO.File]::ReadAllText($Handle.Path) -ne $Handle.Original) { throw "RESTORE FAILED: $($Handle.Path)" }
}

$BASIS = "lib/messages/informational-basis.ts"

$Mutations = @(
    @{ Id = "ma"; Desc = "invalidation ignores the PRESENTED-FORM change"; Rel = $BASIS
       Find = "        cached.basisId === basisId &&`r`n        cached.formId === formId"
       Replace = "        cached.basisId === basisId" }
    @{ Id = "mb"; Desc = "a failed count reports 0 instead of withholding"; Rel = $BASIS
       Find = "    } catch {`r`n        return undefined`r`n    }"
       Replace = "    } catch {`r`n        return 0`r`n    }" }
    @{ Id = "mc"; Desc = "the reuse gate ignores the WITHHELD-amount check"; Rel = $BASIS
       Find = "        cached.tokens !== undefined &&`r`n"
       Replace = "" }
    @{ Id = "md"; Desc = "form identity drops the digest (the cheap structural proxy)"; Rel = $BASIS
       Find = 'return `${kind}:${texts.length}:${chars}:${fnv1a32(texts.join("\u0000")).toString(16)}`'
       Replace = 'return `${kind}:${texts.length}:${chars}`' }
    @{ Id = "me"; Desc = "an unavailable basis yields a SENTINEL id instead of null"; Rel = $BASIS
       Find = 'return decision.kind === "unavailable" ? null : decision.counterId'
       Replace = 'return decision.kind === "unavailable" ? "unavailable" : decision.counterId' }
)

Write-Host "=== CALIBRATION 1/2 — confusable negative (clean tree) ==="
$clean = Invoke-Suite
Write-Host ("  tests={0} failedLeaves={1}" -f $clean.Tests, $clean.Failed)
if ($clean.Tests -lt $TestFloor) {
    Write-Host "--- captured tail (why the parse failed) ---"
    Write-Host $script:LastRawSample
    throw "ABORT: suite did not run or was not parsed (tests=$($clean.Tests) < $TestFloor). A zero here would be indistinguishable from survival."
}
if ($clean.Failed -ne 0) { throw "ABORT: clean tree is not green ($($clean.Failed) leaves failing)." }

Write-Host "=== CALIBRATION 2/2 — positive case (mutation ma must be detected) ==="
$probe = Set-Mutation -Rel $Mutations[0].Rel -Find $Mutations[0].Find -Replace $Mutations[0].Replace
try { $pos = Invoke-Suite } finally { Restore-Mutation $probe }
Write-Host ("  tests={0} failedLeaves={1}" -f $pos.Tests, $pos.Failed)
if ($pos.Failed -lt 1) { throw "ABORT: the harness cannot parse a failure it provoked." }
Write-Host "  CALIBRATED.`n"

$results = @()
foreach ($m in $Mutations) {
    Write-Host ("=== {0} — {1} ===" -f $m.Id, $m.Desc)
    $h = Set-Mutation -Rel $m.Rel -Find $m.Find -Replace $m.Replace
    try { $r = Invoke-Suite } finally { Restore-Mutation $h }
    Write-Host ("  killed={0} tests={1}" -f $r.Failed, $r.Tests)
    foreach ($n in $r.Names) { Write-Host "    - $n" }
    $results += [pscustomobject]@{ Id = $m.Id; Killed = $r.Failed; Names = ($r.Names -join " | ") }
}

Write-Host "`n=== TABLE ==="
$results | ForEach-Object { "{0}  killed={1}" -f $_.Id, $_.Killed }
$survivors = @($results | Where-Object { $_.Killed -eq 0 })
if ($survivors.Count -gt 0) { Write-Host "`nSURVIVORS (undetected):"; $survivors | ForEach-Object { Write-Host "  $($_.Id)" } }
else { Write-Host "`nNothing survived." }
