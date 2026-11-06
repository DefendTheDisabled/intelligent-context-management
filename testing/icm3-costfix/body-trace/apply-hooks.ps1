# Author: Partner-Opus 2026-11-06 — apply (or -Revert) the D1 body-trace hooks in lib/.
# The hooks call optional globals that only testing/icm3-costfix/body-trace/preload.mjs defines;
# they are applied for a trace run and reverted afterwards. They are never committed.
param([switch]$Revert)
$ErrorActionPreference = "Stop"
$wt = (Resolve-Path "$PSScriptRoot\..\..\..").Path
$files = "lib/host/v2/evidence.ts", "lib/host/v2/policy-view.ts", "lib/host/v2/cold-selection.ts"
if ($Revert) { $files += "lib/host/v2/application-accounting.ts", "lib/host/v2/withholding.ts" }
if ($Revert) { git -C $wt checkout -- @files; git -C $wt status --short -- @files; return }
function Edit-Once($path, $old, $new) {
    $full = Join-Path $wt $path
    $text = [IO.File]::ReadAllText($full)
    $old = $old -replace "`r`n", "`n"; $new = $new -replace "`r`n", "`n"
    if ($text.Contains("`r`n")) { $old = $old -replace "`n", "`r`n"; $new = $new -replace "`n", "`r`n" }
    $at = $text.IndexOf($old)
    if ($at -lt 0 -or $text.IndexOf($old, $at + 1) -ge 0) { throw "hook anchor not unique in $path" }
    [IO.File]::WriteAllText($full, $text.Replace($old, $new))
}
Edit-Once "lib/host/v2/evidence.ts" @"
    return {
        messages,
        bySeq,
        rowByID,
"@ @"
    const __traced = {
        messages,
        bySeq,
        rowByID,
"@
Edit-Once "lib/host/v2/evidence.ts" @"
        unsettled,
    }
}
"@ @"
        unsettled,
    }
    ;(globalThis as any).__icmTraceMapped?.(__traced)
    return __traced
}
"@
Edit-Once "lib/host/v2/policy-view.ts" @"
    const snapshot = deriveCurrentCompressionSnapshot(policy, mapped.messages)
"@ @"
    const snapshot = deriveCurrentCompressionSnapshot(policy, mapped.messages)
    ;(globalThis as any).__icmTraceTag?.(mapped, (m: WithParts) => snapshot.view.omittedMessageIds.has(m.info.id)
        ? "omitted" : isNativelyCompacted(policy, m) ? "outside" : "shown", view, "policy")
    ;(globalThis as any).__icmTracePlant?.(mapped)
"@
Edit-Once "lib/host/v2/cold-selection.ts" @"
        current()
        state.outputAuthority = graph.graph
"@ @"
        current()
        ;(globalThis as any).__icmTraceTag?.(mapped, () => {
            const s = deriveCurrentCompressionSnapshot({ ...state, outputAuthority: graph.graph } as any, mapped.messages)
            return (m: any) => s.view.omittedMessageIds.has(m.info.id) ? "omitted" : "shown"
        }, readable, "cold")
        state.outputAuthority = graph.graph
"@
Edit-Once "lib/host/v2/cold-selection.ts" @"
import { observeReadingCurrency } from "../../state/reading-provenance"
"@ @"
import { observeReadingCurrency } from "../../state/reading-provenance"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
"@
if ($env:ICM_TRACE_HOOKS -eq "writes") {
    Edit-Once "lib/host/v2/policy-view.ts" @"
    const messages = structuredClone(mapped.messages)
"@ @"
    const messages = structuredClone(mapped.messages)
    ;(globalThis as any).__icmTraceWrites?.(messages, "policy-clone")
"@
    Edit-Once "lib/host/v2/policy-view.ts" @"
    const projectedRecords = policyRecords(view, await loadContextRuntime())
"@ @"
    ;(globalThis as any).__icmTraceWrites?.(mapped.messages, "policy-raw", true)
    const projectedRecords = policyRecords(view, await loadContextRuntime())
"@
    Edit-Once "lib/host/v2/application-accounting.ts" @"
        const messages = structuredClone(input.basis.mapped.messages)
"@ @"
        const messages = structuredClone(input.basis.mapped.messages)
        ;(globalThis as any).__icmTraceWrites?.(messages, "accounting-clone")
"@
    Edit-Once "lib/host/v2/withholding.ts" @"
    const messages = structuredClone(basis.mapped.messages)
"@ @"
    const messages = structuredClone(basis.mapped.messages)
    ;(globalThis as any).__icmTraceWrites?.(messages, "withholding-clone")
"@
    Edit-Once "lib/host/v2/cold-selection.ts" @"
            settings: { ...config.tools.settings, appliedCallPlaceholders: false } } }, structuredClone(mapped.messages))
"@ @"
            settings: { ...config.tools.settings, appliedCallPlaceholders: false } } }, ((m: any) => ((globalThis as any).__icmTraceWrites?.(m, "cold-clone"), m))(structuredClone(mapped.messages)))
"@
    $files += "lib/host/v2/application-accounting.ts", "lib/host/v2/withholding.ts"
}
git -C $wt diff --stat -- @files
