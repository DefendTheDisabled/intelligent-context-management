# Build the round-7 mutation manifest.
#
# The 13 re-runs are TRANSFERRED PROGRAMMATICALLY from the manifests that already own them,
# never retyped: a retyped `find` string that drifts by one character becomes a silent no-op
# that scores as SURVIVAL. `knownRed` is transferred the same way, so its exact bytes match the
# declaration that passed on the clean tree in earlier rounds.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$mutDir = Join-Path $root "scripts/mutations"

$want = @('cx','cr','cg','ch','ci','cj','cn','cp','cq','cs','ct','cu','cv')
$byId = @{}
$knownRed = $null
foreach ($f in Get-ChildItem $mutDir -Filter *.json) {
    $m = Get-Content $f.FullName -Raw | ConvertFrom-Json
    if ($null -eq $knownRed -and $m.PSObject.Properties.Name -contains 'knownRed' -and $m.knownRed) {
        if ($f.Name -eq 'cp058-l5b-ii-b-1c.json') { $knownRed = $m.knownRed }
    }
    foreach ($mu in $m.mutations) {
        if ($want -contains $mu.id -and -not $byId.ContainsKey($mu.id)) { $byId[$mu.id] = $mu }
    }
}
foreach ($id in $want) { if (-not $byId.ContainsKey($id)) { throw "MISSING MUTATION $id - refusing to write a partial manifest" } }
if (-not $knownRed) { throw "MISSING knownRed - refusing to write a manifest whose baseline is undeclared" }

# --- This round's own two -----------------------------------------------------------------
$cy = [pscustomobject]@{
    id = "cy"
    description = "activation is gated on ordinary awareness, so the OVERFLOW-ONLY binder never values in P"
    file = "lib/hooks.ts"
    find = "    if (unvaluedTransaction?.requiresPValuation === true) {"
    replace = "    if (config.contextAwareness.enabled && unvaluedTransaction?.requiresPValuation === true) {"
    type = "type-1"
    expectKills = @(
        "OVERFLOW-ONLY binder (contextAwareness.enabled=false): the same separation holds"
    )
    expectKillsNote = "Same LINE as ``cg``, deliberately, and a different REPLACEMENT: ``cg`` disables activation for every ingress, ``cy`` disables it for exactly one. Only a per-ingress arm can tell those apart, which is why the overflow-only arm had to bind through ``preflightOverflowAccounting`` first - before that correction this mutation could not have been discriminated, because the arm was a second ENROLLED run. Under ``cy`` the overflow-only arm's base moves by E (240) instead of P (1304) and its base assertion fails, while the enrolled arm is untouched."
}
$cz = [pscustomobject]@{
    id = "cz"
    description = "the step counter stops preferring the bound transaction, so P is re-resolved from the route after the E-derived write"
    file = "lib/messages/overflow-protection.ts"
    find = "    if (transaction) return resolveTransactionCounter(state, transaction)"
    replace = "    if (false && transaction) return resolveTransactionCounter(state, transaction)"
    type = "type-2"
    expectKills = @()
    expectKillsNote = "PREDICTED SURVIVOR, recorded as a prediction BEFORE the run so the result cannot be rationalised after it. Tier 1 prefers the bound transaction; tiers 2/3 re-resolve from the bound identity or the last user message. In every fixture this round the route and the bound transaction AGREE - MISMATCHED resolves bytelen both ways, the o200k row resolves o200k both ways, the claude2x1.35 row resolves claude2x1.35 both ways - so the tier preference is behaviourally unobservable here. Worse, discriminator 3 captures its expected counter kind THROUGH ``resolveStepOverflowCounter`` itself, so under this mutation both sides move together and the expectation tracks the bug. If it survives, that is a measured statement about coverage - the tier-1 preference has no behavioural test - not evidence the mutation is wrong."
}

$out = [ordered]@{
    landing = "CP-ctx-058 L5b-ii-b-1c round 7 - discriminator 3 and T7 under activation, region kinds, o200k outcome row, S-2"
    note = "The 13 re-runs and knownRed are transferred programmatically by scripts/build-r7-manifest.ps1 from the manifests that own them; only cy and cz are authored here. cz is declared a PREDICTED SURVIVOR with its reason stated before the run."
    knownRed = $knownRed
    mutations = @($want | ForEach-Object { $byId[$_] }) + @($cy, $cz)
}
$path = Join-Path $mutDir "cp058-l5b-ii-b-1c-r7.json"
$out | ConvertTo-Json -Depth 12 | Set-Content -Path $path -Encoding utf8
"WROTE $path"
"mutations: $($out.mutations.Count)  ids: $(($out.mutations | ForEach-Object { $_.id }) -join ',')"
"knownRed: $($knownRed.Count) entries"
