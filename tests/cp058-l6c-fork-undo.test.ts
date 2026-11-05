import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { projectedForkAndCold as forkAndCold, message, observe, productionFixture, text } from "./cp054-production-fixture.js"
import { getSessionFilePath, saveSessionState } from "../lib/state/persistence.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    findLastTokenizedAssistantIndex,
    projectOverflow,
    resolveOverflowAnchorIndex,
} from "../lib/messages/overflow-protection.js"
import { requiresFullCurrentViewProjection } from "../lib/token-utils.js"
import type { WithParts } from "../lib/state/types.js"
import { witnessNativeForkUnit } from "./host-v2-fork-unit-fixture"

/**
 * CP-ctx-058 L6c — §5.6 population (d): historical fork-producer and undo/restore contract.
 *
 * R47 removed the v1 custody writer. The shared fixture now proves ONLY pure graph projection
 * and ordinary serialization/cold loading. The two native replacement cases below use real
 * Core fork/lifecycle/read for whole-unit omission and inherited-binding normalization; the
 * retired sidecar migration/warning/cutoff assertions are not Core's contract. This is component
 * evidence, not native runner acceptance or a waiver of the M3 legacy converter's obligations.
 * The derivation below records why the original v1 producer shape was needed.
 *
 * ⚠ THE REDUCED-CARRY ROUTE IS REACHED HERE FOR THE FIRST TIME, AND THE SHAPE HAD TO BE DERIVED
 * RATHER THAN ASSUMED. Plan §7.57 predicted it from "a fork whose `messageIDMap` omits a compression
 * anchor — which is what an ordinary fork-from-a-point does". That prediction is FALSE, and the
 * reason is in the host: OpenCode's fork copy loop walks `msgs` chronologically and `break`s at the
 * boundary (`packages/opencode/src/session/session.ts:971-994`), so `messageIDMap` is always a
 * contiguous PREFIX. Both throw sites require the COMMIT mapped and the ANCHOR not
 * (`output-authority-graph-fork.ts:152` and `:176`), and a compression's anchor is the first message
 * of its selected range while its commit is the operation that applied it — necessarily later. A
 * prefix that maps the commit therefore always maps the anchor, and a prefix fork can never reach
 * the throw.
 *
 * What CAN reach it is a source whose anchor message left HOST history before the fork — a revert or
 * undo. The commit still survives (`sourceSurvives` passes), the anchor is simply not in `msgs` any
 * more, so it is absent from `messageIDMap` while later messages are present. That is the shape
 * driven below, and ICM's own code already treats host history as reversible in exactly this way
 * (`token-utils.ts:833-840`, on revert re-exposing an older inherited reading).
 */

/** The compression anchor measured on this fixture — `selectedSourceMessageIds[0]`, not a guess. */
const ANCHOR_MESSAGE = "R1"

const FORK_REASON_ANCHOR_NOT_COPIED = "exact compression anchor message was not copied"

type Built = Awaited<ReturnType<typeof buildForkedChild>>

/**
 * Compress → execute → (optionally revert the anchor) → graph projection → cold-loaded child.
 * This helper supplies the two retained ordinary graph/cold-load cases. The two former
 * reduced-carry producer cases below use the actual Core whole-unit/binding witnesses instead.
 *
 * `revertAnchor` is the single variable between the two arms. Everything else — the fixture, the
 * compression, the execute, the save — is held fixed, so an outcome that differs between them is
 * attributable to the anchor's presence in host history and to nothing else.
 */
async function buildForkedChild(revertAnchor: boolean) {
    const f = productionFixture()
    // Pin the factor: at the 1.35 default an Anthropic route's declared incumbent changes kind, and
    // this population is about carry rather than currency.
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = 1
    await f.compress()
    const executed: any = await f.execute()
    assert.ok(!executed?.isError, "PREMISE: the real execute applied the compression")
    assert.equal(f.state.outputAuthority.records.length, 1, "PREMISE: exactly one compression record")

    const parent: any = structuredClone(f.state.outputAuthority.records[0])
    assert.equal(parent.kind, "exact-compress", "PREMISE: the record is a CANDIDATE exact compress")
    assert.equal(
        parent.anchorMessageId,
        ANCHOR_MESSAGE,
        "PREMISE: the anchor is the message this case reverts — measured, not assumed",
    )
    assert.ok(
        parent.originProof?.originBoundFingerprint,
        "PREMISE: bind stamped an origin proof to carry across the fork",
    )
    assert.ok(await saveSessionState(f.state, f.logger, f.raw), "PREMISE: the parent sidecar published")

    if (revertAnchor) {
        // HOST REVERT. The anchor leaves host history; the commit (`execute-author`) does not.
        f.raw = f.raw.filter((m) => m.info.id !== ANCHOR_MESSAGE)
        assert.ok(
            f.raw.some((m) => m.info.id === "execute-author"),
            "PREMISE: the COMMIT survives the revert — otherwise the record is a legitimate temporal drop",
        )
    }

    const child = await forkAndCold(f, f.raw)
    // R47: graph projection is not the deleted custody publisher. Native whole-unit
    // and binding replacements: host-v2-r47-fork-units.test.ts's positive/negative
    // cases and accounting-kernel's two "R76 ... copied high-clock readings" cases.

    const state: any = child.state
    state.contextAwareness.usableCapacity = 20_000
    state.modelContextLimit = state.modelInputLimit = 20_000
    state.contextAwareness.lastTokenCount = 10_000
    return {
        f,
        child,
        state,
        raw: child.raw as WithParts[],
        parent,
    }
}

/** The projection as production reads it: over the RENDERED view, never over raw. */
function projectRendered(b: Built, view: WithParts[]) {
    const model = observe({ ...(b.child as any), raw: view }, view).model
    const projection = projectOverflow(b.state, b.child.config, model, new Set())
    assert.ok(projection, "PREMISE: the projection resolves — a null return would assert nothing")
    return projection
}

/** Persist through THIS build's writer and return the raw bytes, for byte-level claims. */
async function persistedBytes(b: Built, view: WithParts[]) {
    assert.ok(await saveSessionState(b.state, b.child.logger, view), "PREMISE: the child sidecar published")
    return readFileSync(getSessionFilePath(b.state.sessionId), "utf8")
}

describe("CP-ctx-058 L6c — §5.6 population (d): fork", () => {
    it("ORDINARY fork: compression CARRIES, and its origin digest crosses unchanged because it is provenance", async () => {
        const b = await buildForkedChild(false)
        // The retired v1 migration/warning event is not a Core publication contract.

        const carried: any = b.state.outputAuthority.records[0]
        assert.equal(b.state.outputAuthority.records.length, 1, "the record crossed the fork")
        assert.equal(carried.kind, "exact-compress")

        // §5.5's provenance clause, MEASURED: "Do not rehash historical origin digests: they are
        // provenance". L6b advanced the bound domain to `BOUND_V7`; if the fork recomputed the
        // stamp, a record minted before that hop would come out of a fork with a different digest
        // and its provenance would be silently rewritten by an unrelated operation.
        assert.equal(
            carried.originProof.originBoundFingerprint,
            b.parent.originProof.originBoundFingerprint,
            "the origin digest is CARRIED, never recomputed",
        )
        // …and the FIRING CONTROL that the fork does compute fresh identity where it should: the
        // lineage hop binds to the parent's record-integrity fingerprint, which did not exist on the
        // parent's record before this fork. Without it, "unchanged" could mean "nothing happened".
        assert.equal(carried.forkLineage.length, 1, "the fork minted exactly one lineage hop")
        assert.equal(
            carried.forkLineage.at(-1).sourceRecordIntegrityFingerprint,
            b.parent.recordIntegrityFingerprint,
            "CONTROL: the hop carries freshly-bound identity, so the carried digest above is a choice",
        )

        // The graph is live in the child, not merely present: the block renders and the replay
        // validates against target raw.
        const rendered = observe(b.child as any, b.raw)
        assert.equal(rendered.replay.activeBlocks.size, 1, "the carried block RENDERS in the child")

        // Anchored, and the cutoff is not armed — an ordinary fork carries compression remapped, so
        // every inherited reading still measured a view the child will reproduce.
        assert.equal(b.state.contextAwareness.inheritedReadingCutoff, undefined)
        assert.equal(requiresFullCurrentViewProjection(b.state, b.raw), false)
        assert.equal(
            resolveOverflowAnchorIndex(b.state, b.raw),
            findLastTokenizedAssistantIndex(b.raw),
            "the projection anchors at the last tokenized assistant",
        )

        // §5.5 row 2 at the FORK boundary. The twin is gone from `lib/`; this asserts it is also
        // absent from what a fork actually writes, on the bytes.
        const bytes = await persistedBytes(b, b.raw)
        for (const key of ["ordinaryCounterpart", "legacyPathEffects", "legacyBasis", "legacyTokens"]) {
            assert.ok(!bytes.includes(key), `a forked child's sidecar carries no twin field ${key}`)
        }
        // CONTROL on the same bytes and the same search: a key that IS there must be found, or the
        // four absences above are indistinguishable from a broken read.
        assert.ok(bytes.includes("originBoundFingerprint"), "CONTROL: the byte search reports presence too")
        assert.equal(JSON.parse(bytes).persistedVersion, 7, "no sidecar-version increment at a fork (§5.5)")

        // EP-D-ii, at the fork boundary. `contextCountBasis` is PROCESS-ONLY and must not be
        // inherited; the carried record, its digest and its lineage hop above are the firing control
        // that this same fork does transfer state.
        assert.equal(b.state.contextCountBasis, null, "the retained basis is process-only (EP-D-ii)")
    })

    it("R47 reduced carry replacement: Core drops an uncopyable whole unit, without a phantom graph", async () => {
        // R47 retires warning/migration/old cutoff fields, NOT whole-unit integrity.
        // The actual Core fork/lifecycle/M1b read checks the uncopyable anchor,
        // absence of every unit record, no phantom graph, and warm/cold reading admission.
        await witnessNativeForkUnit(true, false)
    })

    it("R47 release replacement: own Core preparation earns a binding after unbound inherited usage", async () => {
        // Native credit is bound by R76, not by the retired sidecar time cutoff.
        // Same real child: inherited usage demonstrably unbound first, then a real
        // Core preparation and own usage earn a binding. Real application credit is
        // independently checked by the two R76 accounting-kernel tests.
        await witnessNativeForkUnit(true, true)
    })
})

describe("CP-ctx-058 L6c — §5.6 population (d): undo / cold restore at BOUND_V7", () => {
    it("a sidecar written AFTER a fork cold-restores to the same graph and the same render", async () => {
        // WHAT THIS ADDS, stated because most of the duty is already carried elsewhere. The existing
        // suites drive undo and cold restore extensively — `cp054-historical-production.test.ts:151`
        // (suffix undo through save/restart and public fork), `:165` (boundary-only deaths survive
        // cold load and fork), `cp054-production-proof.test.ts:20` (cold/fork/shared death),
        // `compress-journal.test.ts:137` (a non-surviving commit IS the undo) and the L6b digest
        // golden at `active-representation.test.ts:386-406`. `forkAndCold` itself cold-loads what the
        // FORK HANDLER wrote. The gap is the next save: a sidecar this build's ordinary writer
        // produces for an already-forked session, whose records were minted under `BOUND_V7`.
        const b = await buildForkedChild(false)
        const graph = structuredClone(b.state.outputAuthority)
        assert.equal(graph.records.length, 1, "PREMISE: the child has a carried record to round-trip")
        const liveRender = observe(b.child as any, b.raw).model

        await persistedBytes(b, b.raw)

        const cold: any = createSessionState()
        cold.sessionId = b.state.sessionId
        assert.ok(
            await restoreFromPersistence(cold, b.state.sessionId, b.child.logger, b.raw),
            "the post-fork sidecar reloads",
        )
        assert.equal(cold.persistedStateUnreadable, null)
        assert.deepEqual(
            cold.outputAuthority,
            graph,
            "a restart after a fork is not a second migration or a floor shift",
        )
        assert.deepEqual(
            observe({ ...(b.child as any), state: cold }, b.raw).model,
            liveRender,
            "…and the cold session renders byte-identically to the live one",
        )
        // The origin digest survives the whole round trip untouched — fork, then write, then read.
        assert.equal(
            (cold.outputAuthority.records[0] as any).originProof.originBoundFingerprint,
            b.parent.originProof.originBoundFingerprint,
        )
    })
})
