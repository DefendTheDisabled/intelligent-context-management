/**
 * CP-ctx-058 L9-R / R5 - §6 ROW 9, PRODUCER-WITNESSED AT SWEEP.
 *
 * WHAT WAS MISSING. The legacy-call sentinel drives four producers and establishes, by a counter
 * that THROWS, that none of them invokes Claude-2 arithmetic on a qualified modern route. Sweep is
 * not among them: §7.52's census lists five producers and sweep is not one, and - checked rather
 * than assumed - no test in the suite installed a legacy wrapper on sweep's own detached path. So
 * §6 row 9's retirement rested on source reading and typecheck alone.
 *
 * The L6 fixes round narrowed that gap but did not close it. Mutation `de` (a legacy call
 * reinstated at sweep) went from a deliberate zero-kill survivor to killing the Claude-2 reach
 * census, and its own row states the bound exactly: "this is SOURCE-level coverage of sweep, not
 * the producer-witnessed invocation evidence §6 row 9 still lacks - a legacy call reinstated at
 * sweep is now DETECTED, while what sweep actually does at runtime remains outside every instrument
 * in the suite." These two leaves are that runtime evidence.
 *
 * ⚠ WHY THE INSTRUMENT REACHES INSIDE SWEEP, which is not obvious and is the reason this test can
 * exist at all. `handleSweepCommand` runs on a DETACHED clone (`sweep.ts:198-199`), and a spread
 * cannot carry `ordinaryCounters` because the property is non-enumerable - so sweep copies the
 * registry across explicitly by reference (`:205-210`). A wrapper installed on the outer state's
 * registry before the call is therefore the same object the detached clone counts through.
 *
 * ⚠ THE PREMISE THAT STOPS THIS PASSING VACUOUSLY. An absence-asserting leaf is satisfied just as
 * well by a producer that never ran - the failure mode §7.58's `dn` recorded, where every assertion
 * degraded together and the leaf passed whether or not the thing under test was armed. So each leaf
 * asserts sweep's own completion event (`sweep.ts:521-523`) with a NON-ZERO `toolsSwept` and
 * `tokensSaved`: sweep reached `calculateToolTokenReductions` (`:445`) and valued real bodies. That
 * is the exact line `de` plants its witness immediately after (`:452`).
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { LEGACY_BODY_PROFILE_ID } from "../lib/accounting/legacy-body-counter.js"
import type { OrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { message, productionFixture, text, toolPart } from "./cp054-production-fixture.js"

const MODERN = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const LEGACY = {
    providerId: "anthropic",
    modelId: "claude-legacy-unqualified",
    apiModelId: "claude-legacy-unqualified",
}

/** The sentinel's error class, so a throw is attributable to THIS instrument rather than to an
 *  unrelated failure on the same path - which would otherwise read as a pass. */
class LegacyCounterInvoked extends Error {
    constructor(method: string) {
        super(`LEGACY COUNTER INVOKED via ${method}`)
        this.name = "LegacyCounterInvoked"
    }
}

/**
 * The sentinel's throwing counter, replicated field-for-field from
 * `cp058-l6-legacy-call-sentinel.test.ts` - including the DESCRIPTOR route, which the L6-fixes
 * audit (F-1) added after `recordLegacyCalls` was measured returning a confident zero on a route
 * that was demonstrably counting. Covering only `registry.legacy` would reproduce that blind spot
 * here.
 */
function forbidLegacyCalls(state: { ordinaryCounters: any }): void {
    const registry = state.ordinaryCounters
    const inner: OrdinaryBodyCounter = registry.legacy
    const forbidding = {
        ...inner,
        count(_value: string): number {
            throw new LegacyCounterInvoked("count")
        },
        countBatch(_values: readonly string[]): number {
            throw new LegacyCounterInvoked("countBatch")
        },
    }
    const isLegacyDescriptor = (d: any) =>
        !!d &&
        d.profileId === inner.profileId &&
        d.algorithmRevision === inner.algorithmRevision &&
        d.assetId === inner.assetId
    state.ordinaryCounters = {
        ...registry,
        legacy: forbidding,
        resolveDescriptor: (d: any) =>
            isLegacyDescriptor(d) ? forbidding : registry.resolveDescriptor(d),
    }
}

/** The recorder half, same surface, for the positive direction. */
function recordLegacyCalls(state: { ordinaryCounters: any }): () => number {
    const registry = state.ordinaryCounters
    const inner: OrdinaryBodyCounter = registry.legacy
    let calls = 0
    const recording = {
        ...inner,
        count(value: string) {
            calls++
            return inner.count(value)
        },
        countBatch(values: readonly string[]) {
            calls++
            return inner.countBatch(values)
        },
    }
    const isLegacyDescriptor = (d: any) =>
        !!d &&
        d.profileId === inner.profileId &&
        d.algorithmRevision === inner.algorithmRevision &&
        d.assetId === inner.assetId
    state.ordinaryCounters = {
        ...registry,
        legacy: recording,
        resolveDescriptor: (d: any) =>
            isLegacyDescriptor(d) ? recording : registry.resolveDescriptor(d),
    }
    return () => calls
}

/**
 * A fixture with a genuine sweep candidate: a fresh user boundary, then an ordinary `read` output
 * with a real body. Sweep collects tool ids strictly AFTER the last user message
 * (`findLastUserMessageIndex`), so without the new boundary its candidates would be the fixture's
 * management-tool outputs, several of which `config.commands.protectedTools` holds - and the leaf
 * would then measure a skip rather than a valuation.
 */
async function sweepFixture(identity: any, modern: boolean) {
    const registry = modern ? (await injectedModernRegistry()).registry : undefined
    const f = productionFixture(registry ? { identity, ordinaryCounters: registry } : { identity })
    const added = [
        message("sweep-turn", 30, [text("sweep-turn-text", "please sweep")], "user"),
        message("sweep-author", 31, [
            toolPart("sweepAA", "read", `SWEEPABLE BODY ${"x".repeat(40)} `.repeat(60)),
        ]),
    ]
    // The fixture rewrites `info` provider/model for its OWN initial array only, so a pushed
    // message keeps `message()`'s `test` defaults and sweep declines on "ordinary model mismatch"
    // before reaching any valuation. Measured, not guessed: that decline is what the first draft of
    // this fixture produced.
    for (const m of added) {
        Object.assign(m.info as any, {
            sessionID: f.state.sessionId,
            providerID: identity.providerId,
            modelID: identity.modelId,
            model: { providerID: identity.providerId, modelID: identity.modelId },
        })
    }
    // `sweep-author` must be the OWNER of the current request AND carry the accepted reading.
    // Sweep's gate gives two ways past its forward-evidence conjunct - a recorded owning
    // observation, or `owner.id === selected.id` - and this fixture satisfies both, through the
    // real `accept`/`own` producers rather than by hand-setting state.
    ;(added[1].info as any).tokens = {
        input: 10_000,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    f.raw.push(...added)
    f.accept("sweep-author")
    await f.own("sweep-author")
    f.ready()
    return f
}

function sweepCtx(f: any) {
    return {
        client: f.context.client,
        state: f.state,
        config: f.config,
        logger: f.logger,
        sessionId: f.state.sessionId!,
        messages: f.raw,
        args: [] as string[],
        workingDirectory: "",
    }
}

/** Sweep's own completion event - the premise that the producer actually reached valuation. */
function completion(f: any) {
    const done = f.events.filter(
        (e: any) => e.level === "info" && String(e.message) === "Sweep command completed",
    )
    assert.equal(done.length, 1, "PREMISE: sweep ran to completion exactly once")
    return done[0].fields as { toolsSwept: number; tokensSaved: number }
}

describe("CP-ctx-058 L9-R - §6 row 9: sweep, producer-witnessed", () => {
    it("MODERN ROUTE: a real sweep through the real path NEVER invokes the legacy counter", async () => {
        const f = await sweepFixture(MODERN, true)
        assert.notEqual(
            activeOrdinaryCounter(f.state).profileId,
            f.state.ordinaryCounters.legacy.profileId,
            "PREMISE: this session's selected ordinary counter is a distinct modern profile",
        )

        // Installed AFTER construction, exactly as the sentinel does it: every twin producer reads
        // `state.ordinaryCounters.legacy` at call time rather than capturing it, so the wrapper is
        // observed by all of them and the measurement stays about the ARM rather than about setup.
        forbidLegacyCalls(f.state)
        await handleSweepCommand(sweepCtx(f))

        const done = completion(f)
        assert.ok(done.toolsSwept > 0, "PREMISE: sweep actually swept a candidate")
        assert.ok(
            done.tokensSaved > 0,
            "PREMISE: sweep valued a real body, so it reached `calculateToolTokenReductions`",
        )
    })

    it("CALIBRATION: the SAME sweep on a genuine legacy route DOES invoke the legacy counter", async () => {
        // The other direction, and it is what makes the leaf above mean something. Without it,
        // "the throwing counter did not fire" is equally satisfied by an instrument that was never
        // on the path that runs - the vacuous pass the sentinel's own docblock exists to exclude.
        const f = await sweepFixture(LEGACY, false)
        assert.equal(
            activeOrdinaryCounter(f.state).profileId,
            LEGACY_BODY_PROFILE_ID,
            "PREMISE: this session's selected ordinary counter IS the legacy profile",
        )

        const calls = recordLegacyCalls(f.state)
        await handleSweepCommand(sweepCtx(f))

        const done = completion(f)
        assert.ok(done.toolsSwept > 0, "PREMISE: the same sweep swept a candidate")
        assert.ok(done.tokensSaved > 0, "PREMISE: the same sweep valued a real body")
        assert.ok(
            calls() > 0,
            "the legacy counter IS reached through sweep when legacy is the selected basis",
        )
    })
})
