import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { forkAndCold, message, observe, productionFixture, text } from "./cp054-production-fixture.js"
import { getSessionFilePath, saveSessionState } from "../lib/state/persistence.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    findLastTokenizedAssistantIndex,
    projectOverflow,
    resolveOverflowAnchorIndex,
} from "../lib/messages/overflow-protection.js"
import { requiresFullCurrentViewProjection } from "../lib/token-utils.js"
import type { WithParts } from "../lib/state/types.js"

/**
 * CP-ctx-058 L6c — §5.6 population (d): FORK and UNDO/RESTORE, driven through the REAL producer.
 *
 * §12.1's standard governs here exactly as it does for the persisted populations: "Use real writer
 * output for each case, not a hand-made state an old writer never emitted." So every case below
 * reaches its child through `createSessionForkedHandler` — the actual host fork handler — and never
 * by calling a remap helper on a constructed envelope.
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
 * Compress → execute → (optionally revert the anchor) → REAL fork handler → cold-loaded child.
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

    const firstEvent = f.events.length
    const child = await forkAndCold(f, f.raw)
    const emitted = f.events.slice(firstEvent)
    const migrated = emitted.find((e) => String(e.message).startsWith("Migrated ICM state"))
    assert.ok(migrated, "PREMISE: the real fork handler ran to completion and reported its outcome")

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
        migrated,
        carryWarning: emitted.find((e) => String(e.message).startsWith("Previously compressed")),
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
        assert.equal(b.migrated!.fields.compressionCarried, true)
        assert.equal(b.carryWarning, undefined, "an ordinary fork raises no reduced-carry warning")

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

    it("REDUCED CARRY: a reverted anchor drives the real handler down `fork.ts:136`, and the child arms full projection", async () => {
        const b = await buildForkedChild(true)

        // THE THROW SITE, NAMED BY ITS OWN TEXT rather than by a line number that can drift. This
        // string is unique to `output-authority-graph-fork.ts:176`, the CANDIDATE exact arm; the
        // historical arm at `:152` says "historical record anchor message was not copied".
        assert.deepEqual(
            b.carryWarning?.fields?.reasons,
            [FORK_REASON_ANCHOR_NOT_COPIED],
            "the reduced path was taken by `CompressionMappingUnavailableError` from the candidate exact arm",
        )
        assert.equal(b.migrated!.fields.compressionCarried, false)
        assert.equal(b.carryWarning!.fields.sourceCompressionRecordCount, 1, "there WAS a record to lose")

        // Compression is dropped WHOLE (`fork.ts:792-809`), never partially.
        assert.equal(b.state.outputAuthority.records.length, 0)
        assert.equal(observe(b.child as any, b.raw).replay.activeBlocks.size, 0)
        // The baseline goes with it — a count measured against the COMPRESSED source view cannot
        // denominate a child that now renders strictly more (`fork.ts:811-815`).
        assert.equal(b.state.contextAwareness.postManagementBaseline, null)

        // F2-FIRST-PROJECTION, ARMED BY THE REAL PRODUCER. Plan §7.51 item 4 recorded that
        // `forkAndCold` arms nothing; that was true of a whole-copy fork and is retired here.
        const cutoff = b.state.contextAwareness.inheritedReadingCutoff
        assert.equal(typeof cutoff, "number", "`reducedForkContextAwareness` armed a cutoff")
        assert.equal(requiresFullCurrentViewProjection(b.state, b.raw), true)

        // ⚠ THE NON-DEGENERACY PREMISE. With NO tokenized assistant the resolver answers -1 anyway,
        // and this case would be satisfied by a session that simply had no reading. The premise is
        // what makes -1 attributable to the cutoff.
        const lastTokenized = findLastTokenizedAssistantIndex(b.raw)
        assert.ok(lastTokenized >= 0, "PREMISE: a tokenized assistant EXISTS for the anchor to resolve to")
        assert.equal(
            resolveOverflowAnchorIndex(b.state, b.raw),
            -1,
            "the projection full-projects instead of anchoring at that reading",
        )
    })

    it("RELEASE: the same child earning its own reading stands the correction down, and the projection FALLS", async () => {
        // One variable, on ONE child state: the view gains a tokenized assistant created strictly
        // after the cutoff. Nothing on the state is touched, so the predicate's own freshness — asked
        // per step, never latched (`token-utils.ts:123-143`) — is what changes the answer.
        const b = await buildForkedChild(true)
        const cutoff = b.state.contextAwareness.inheritedReadingCutoff as number

        // ⚠ THE PRECONDITION, AND IT IS THE WHOLE DIFFERENCE BETWEEN THIS LEAF DISCRIMINATING AND
        // NOT. Without these two lines every assertion below DEGRADES TOGETHER when the fork arms
        // nothing: `cutoff` is `undefined`, so `cutoff + 1_000` is `NaN`, `requiresFullCurrentView-
        // Projection` answers `false` because there is no cutoff at all — which is exactly what the
        // release asserts — and the retention check compares `undefined` to `undefined`. The leaf
        // then passes whether or not the correction was ever armed. Measured, not theorised:
        // mutation `dn` (the reduced fork arms nothing) left this leaf GREEN until these premises
        // were added, while killing its sibling. A release can only be observed against a
        // correction that was demonstrably ACTIVE first.
        assert.equal(typeof cutoff, "number", "PREMISE: the child is armed before a release is measured")
        assert.equal(
            requiresFullCurrentViewProjection(b.state, b.raw),
            true,
            "PREMISE: the correction is ACTIVE on the un-extended view, so standing down is a change",
        )

        const armed = projectRendered(b, b.raw)

        const earned = message("child-earned", cutoff + 1_000, [text("child-earned-t", "own reply ".repeat(30))])
        ;(earned.info as any).tokens = { input: 11_000, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
        ;(earned.info as any).sessionID = b.state.sessionId
        const released = [...b.raw, earned]

        assert.equal(requiresFullCurrentViewProjection(b.state, released), false, "the correction stands down")
        assert.equal(
            b.state.contextAwareness.inheritedReadingCutoff,
            cutoff,
            "…and the cutoff is RETAINED, because it is permanent provenance rather than clearable state",
        )
        assert.equal(
            resolveOverflowAnchorIndex(b.state, released),
            released.length - 1,
            "the anchor resolves to the reading the child earned for itself",
        )

        // THE CONSEQUENCE, and the relation is what discriminates rather than either magnitude. The
        // released view is a STRICT SUPERSET of the armed one — one more message, carrying an 11,000
        // token reading — and it still projects LOWER, because the armed child was covering restored
        // source that an anchored projection cannot see. A bare `>` could pass on noise; "more
        // content, smaller projection" cannot.
        const releasedProjection = projectRendered(b, released)
        assert.equal(released.length, b.raw.length + 1, "PREMISE: the released view is the armed view plus one")
        assert.ok(
            armed.projected > releasedProjection.projected,
            `full projection must exceed the anchored one: armed ${armed.projected}, released ${releasedProjection.projected}`,
        )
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
