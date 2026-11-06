import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { updateContextUsage } from "../lib/hooks.js"
import { projectOverflow, resolveOverflowAnchorIndex } from "../lib/messages/overflow-protection.js"
import { requiresFullCurrentViewProjection } from "../lib/token-utils.js"
import { createTestSessionState, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import type { WithParts } from "../lib/state/types.js"

/** R47 test retirement ledger — not a blanket waiver of the old 86 fork cases.
 *
 * RETIRE_H: lib/fork's live/disk choice, sidecar backup/atomic target publication,
 * map verification, message/part remapping, lineage-hop construction, reduced-carry
 * warnings and copied live HOLD are removed v1 custody, not a second v2 host.
 *
 * Retained homes by old group:
 * - init invoker/latch, transients, release/reconcile: host-v2-m1c;
 * - child reset authority/diagnostic history: host-v2-fork-reset-evidence;
 * - epoch/tagged stats, unbound inherited usage: cp065-epoch-compatibility and
 *   host-v2-accounting-kernel's R76 actual-credit witnesses;
 * - carried/unprojectable compression as a whole unit: host-v2-r47-fork-units;
 * - FT1–11/15–20 author lifetime, child coordinates, block identity/high-water,
 *   consumption/undo and immutable prose: host-v2-records/m1f-summary/m1g;
 * - FT12/DD12–14/Rule S/FT21–27 bounded/unmarked historical floors, conversion
 *   classification and seals: retained migration/graph kernels and M3. Core
 *   fork cases do NOT qualify or waive those historical conversion obligations.
 *
 * RETAIN_M below is the nonduplicated cutoff permanence/rewind discriminator.
 * Its cutoff is a declared historical-kernel input. Native forks use R76 binding
 * admission, not this removed custody producer. No fork handler/writer is recreated.
 */
const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
const BODY = "restored source that must be projected ".repeat(10000)

function fixture(enabled: boolean) {
    const state = createTestSessionState()
    state.sessionId = "ses_cutoff_kernel"
    state.agentName = "build"
    state.resolvedMode = "optimize"
    state.modelContextLimit = state.modelInputLimit = 50000
    state.contextAwareness.usableCapacity = 50000
    state.contextAwareness.inheritedReadingCutoff = 200
    const config = deepCloneConfig(defaultConfig)
    config.compactionAuto = false
    config.contextAwareness.enabled = enabled
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.modelModes = {}
    config.contextAwareness.overflowProtection.anthropicTokenFactor = 1
    const identity = state.ordinaryReadingIdentity!
    const view = (created: number): WithParts[] => [
        { info: { id: "source", sessionID: state.sessionId!, role: "user", agent: "build",
            model: { providerID: identity.providerId, modelID: identity.modelId }, time: { created: 1 } },
            parts: [{ id: "source-text", type: "text", text: BODY }] } as unknown as WithParts,
        { info: { id: `reading-${created}`, sessionID: state.sessionId!, role: "assistant",
            providerID: identity.providerId, modelID: identity.modelId, time: { created },
            tokens: { input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
            parts: [{ id: `finish-${created}`, type: "step-finish" }] } as unknown as WithParts,
    ]
    const observe = (created: number) => {
        const messages = view(created)
        establishTestAcceptedReading(state, messages[1])
        updateContextUsage(state, config, logger, messages, new Set(), false)
        return messages
    }
    return { state, config, view, observe }
}

describe("retained inherited-reading kernel — cutoff permanence, not native fork custody", () => {
    // The overflow-only arm (4 cases) is RETIRED (v1-only): it drove v1's overflow-only binder,
    // `preflightOverflowAccounting`, which left the 3.x line (necessity recheck N2); 3.x runs the
    // enrolled binder for awareness-off sessions (`host/v2/accounting.ts`), which is this arm.
    for (const enabled of [true]) {
        for (const [created, full] of [[150, true], [200, true], [900, false]] as const) {
            it(`${enabled ? "ordinary" : "overflow-only"}: reading ${created} ${full ? "cannot" : "can"} anchor restored source`, () => {
                const f = fixture(enabled), messages = f.observe(created)
                assert.equal(requiresFullCurrentViewProjection(f.state, messages), full)
                assert.equal(resolveOverflowAnchorIndex(f.state, messages), full ? -1 : 1)
                assert.equal(f.state.contextAwareness.inheritedReadingCutoff, 200)
                const projection = projectOverflow(f.state, f.config, messages, new Set())
                assert.ok(projection)
                if (full) {
                    assert.ok(projection.components.postReadingGrowth > 50000,
                        "the restored pre-reading body is actually charged, not only a flag")
                    assert.ok(projection.projected > projection.triggerThreshold)
                } else {
                    assert.equal(projection.components.postReadingGrowth, 0)
                    assert.ok(projection.projected < projection.triggerThreshold)
                }
                // A repeated projection is not new evidence and cannot consume the cutoff.
                assert.deepEqual(projectOverflow(f.state, f.config, messages, new Set()), projection)
                assert.equal(f.state.contextAwareness.inheritedReadingCutoff, 200)
            })
        }

        it(`${enabled ? "ordinary" : "overflow-only"}: later → inherited → later restores and releases correction without re-arming`, () => {
            const f = fixture(enabled)
            for (const [created, full] of [[900, false], [200, true], [150, true], [900, false]] as const) {
                const messages = f.observe(created)
                assert.equal(requiresFullCurrentViewProjection(f.state, messages), full)
                assert.equal(resolveOverflowAnchorIndex(f.state, messages), full ? -1 : 1)
                assert.equal(f.state.contextAwareness.inheritedReadingCutoff, 200,
                    "standing down never destroys the provenance needed after undo")
                const projection = projectOverflow(f.state, f.config, messages, new Set())!
                assert.equal(projection.components.postReadingGrowth > 50000, full)
            }
        })
    }
})
