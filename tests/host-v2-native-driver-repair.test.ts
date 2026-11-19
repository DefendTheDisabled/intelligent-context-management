/** Bounded Native-adapter regressions: actual services/driver and Core conversion.
 * Inputs and logger observations are fixtures; no policy, log producer or floor is copied. */
import assert from "node:assert/strict"
import { it } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { handleEnumerate, NO_OBSERVATION_GUIDANCE, positionPct } from "../lib/commands/enumerate"
import { currentPresentationCoordinate } from "../lib/messages/utils"
import { classifyAsyncCallbacks, matchCallbackEnvelope, callbackEnvelopePrefix, callbackEnvelopeSuffix } from "../lib/messages/async-task-return"
import { canonicalCallbackTextSha256 } from "../lib/messages/async-task-return"
import { nativeCallbackSpan } from "../lib/host/v2/async"
import { createA3Fixture, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { harness } from "./host-v2-services-fixture"

const callbackID = "msg_repair_callback", childID = "ses_repair_callback_child"
const callbackPrefix = `<subagent sessionID="${childID}" state="completed" description="repair evidence">\n`
const callbackSuffix = "\n</subagent>"
function appendCallback(h: A3Fixture, body: string, description = "repair evidence") {
    const launch = tool("call_repair_launch", "Async task started", "subagent", { description })
    Object.assign(launch.state, { metadata: { status: "running", sessionID: childID, notificationID: callbackID } })
    h.append({ id: "msg_repair_launch", type: "assistant", agent: "build", model: h.entry().boundary,
        content: [launch], time: { created: 1000, completed: 1001 }, finish: "tool-calls" })
    const text = `<subagent sessionID="${childID}" state="completed" description="${description}">\n` + body + callbackSuffix
    h.append({ id: callbackID, type: "synthetic", text, description,
        metadata: { source: "subagent", childID, state: "completed" } })
    return text
}

/** Observe routing of incoming production diagnostics; never emit a fixture diagnostic. */
function diagnosticRoutes(h: A3Fixture) {
    const routes: Array<{ sessionID: string; message: string }> = []
    const logger = h.toolContext.logger, original = logger.forSession.bind(logger)
    assert.equal(Reflect.set(logger, "forSession", (sessionID: string) => {
        const base = original(sessionID)
        return { ...base, debug(message: string, data?: object) {
            if (message === "Protection (effective)" || message === "Overflow projection")
                routes.push({ sessionID, message })
            base.debug(message, data)
        } }
    }), true)
    return routes
}

it("Native repair: first-use effective protection is session-routed and quiet requests do not republish it", async () => {
    const h = await createA3Fixture({ carrier: "allow" })
    try {
        const routes = diagnosticRoutes(h)
        await h.prepare("msg_repair_enrolled")
        await h.prepare("msg_repair_quiet")
        assert.deepEqual(routes.filter((entry) => entry.message === "Protection (effective)"),
            [{ sessionID: h.sid, message: "Protection (effective)" }])
        assert.equal(h.state().protectionConfigLogged, true)
        const io = { ...h.calls }
        assert.deepEqual([...(await h.services.accounting.getFrame(h.sid)!.classify())], [])
        assert.deepEqual(h.calls, io, "without a presented callback, floor correlation does no Core IO")
    } finally { await h.close() }
})

it("Native repair: actual converted Core-labelled callback reaches the floor without weakening raw source admission", async () => {
    const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 0
            config.contextAwareness.accumulationInterval.optimize = 10000000
            config.contextAwareness.overflowProtection.excludedTools = ["read"]
        } })
    try {
        h.window(50000)
        await h.prepare("msg_repair_callback_warm")
        const echo = ["<icm-id>", "msg9999", "</icm-id>"].join("")
        const text = appendCallback(h, "literal <icm-id>msg123</icm-id>\n" + echo + "\n" + "async return body ".repeat(20000))
        const step = await h.prepare("msg_repair_callback_probe", 0, { finish: false })
        assert.equal(step.projection.overTrigger, true)
        const raw = await h.services.toolBridge.readPolicyView(h.sid)
        const source = raw.rawMessages.find((message) => message.info.id === callbackID)!
        const first = source.parts[0]
        assert.ok(first?.type === "text" && source.host)
        assert.equal(first.id, `${callbackID}#0`)
        assert.equal(classifyAsyncCallbacks(raw.rawMessages).get(callbackID)?.kind, "classified", "actual raw positive")
        const altered = (replacement: typeof source) => classifyAsyncCallbacks(raw.rawMessages.map((message) =>
            message === source ? replacement : message)).get(callbackID)
        assert.equal(altered({ ...source, parts: [first, { ...first, id: `${callbackID}#1`,
            text: "\n" + echo }] })?.kind, "not-classified", "two SOURCE text parts still reject, even when the second resembles a label")
        assert.notEqual(altered({ ...source, host: { ...source.host, row: { ...source.host.row,
            metadata: { ...source.host.row.metadata, source: "foreign" } } } })?.kind, "classified", "a foreign envelope does not acquire Native source authority")

        const frame = h.services.accounting.getFrame(h.sid)!
        const counted = frame.view.messages.find((message) => message.info.id === callbackID)!
        assert.equal(counted.parts.length, 2, "the actual conversion has a separate Core-added label part")
        assert.equal(counted.parts[0].id, `${callbackID}#0`, "logical source identity is not a canonical array index")
        assert.ok(counted.parts[0].type === "text" && counted.parts[0].text.includes("<icm-id>msg123</icm-id>"), "ordinary label-like body text is retained")
        assert.equal(counted.parts[0].text.includes(echo), false, "Core's actual source-only echo cleaning is part of the positive path")
        const bytes = JSON.stringify(step.request), identities = [...step.request.messages]
        const io = { ...h.calls }
        const verdict = (await frame.classify()).get(callbackID)
        assert.equal(verdict?.kind, "classified", JSON.stringify(verdict))
        if (verdict?.kind !== "classified") return assert.fail("positive callback not admitted")
        assert.equal(verdict.witness.partId, `${callbackID}#0`)
        assert.equal(verdict.witness.canonicalTextSha256, canonicalCallbackTextSha256(text))
        assert.equal(verdict.value.bodyStart, callbackPrefix.length)
        assert.equal(verdict.value.bodyEnd, counted.parts[0].text.length - callbackSuffix.length, "the Core label is not callback body")
        assert.notEqual(verdict.value.bodyEnd, text.length - callbackSuffix.length, "raw offsets really are stale after the actual Core echo edit")
        assert.equal(h.calls.bodies, io.bodies + 1, "one invocation-local raw correlation pull")
        assert.equal(h.calls.allBodies, io.allBodies + 1,
            "hidden launches and consumed callbacks require the complete raw claim population, not only shown IDs")
        assert.equal(h.calls.view, io.view)
        assert.equal(h.calls.readings, io.readings)
        assert.equal(JSON.stringify(step.request), bytes)
        step.request.messages.forEach((message, index) => assert.equal(message, identities[index]))
        const outcome = await h.floor(step)
        assert.equal(outcome.floor.accepted, "commit", "the actual floor must accept recovery of this isolated callback")
        const stored = (await h.context.view(h.sid, { presented: false, bodies: true })).records.find((record) =>
            record.record?.kind === "replace" && record.record.target.messageID === callbackID)
        assert.ok(stored?.record?.kind === "replace" && stored.record.field === "text")
        assert.ok(typeof stored.record.value === "string" && stored.record.value.startsWith(callbackPrefix) &&
            stored.record.value.endsWith(callbackSuffix), "actual committed replacement preserves the native envelope")
        const original = (await h.context.bodies(h.sid, [callbackID as any], { presented: false }))[0]
        assert.equal((original as any).text, text, "recovery records preserve the original raw callback, including its echo")
    } finally { await h.close() }
})

it("Native repair: actual Native callback census owns its body, while the legacy-only matcher stays negative", async () => {
    const h = await createA3Fixture({ carrier: "allow", change(config) { config.tools.settings.protectedTools = ["task"] } })
    try {
        await h.prepare("msg_repair_census_warm")
        const text = appendCallback(h, "native census body ".repeat(300))
        assert.equal(matchCallbackEnvelope(text, childID, "completed"), null, "the three-argument v1 matcher must not infer Native source evidence")
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        await h.prepare("msg_repair_census")
        assert.ok(state.observationSpine?.kind === "available")
        const occurrence = state.observationSpine.occurrences.find((item) => item.kind === "region" && item.messageId === callbackID)
        assert.ok(occurrence?.kind === "region", "the actual reader/classifier/census chain must emit a Native region")
        assert.equal(occurrence.partId, `${callbackID}#0`)
        assert.ok(occurrence.total > 0)
        // bodyOperable is structural form reach, not a protection verdict. Pin the
        // census ownership here; the original S2 wire test retains its column proof.
        assert.ok((occurrence.channels["callback-region"] ?? 0) > 0)
        assert.ok((occurrence.channels["callback-envelope"] ?? 0) > 0)
        const row = state.observationSpine.messages.find((item) => item.messageId === callbackID)!
        assert.equal(row.columns.regions, occurrence.total)
        assert.equal(row.columns.user, 0)
        assert.equal(row.regionCount, 1)
    } finally { await h.close() }
})

it("Native repair: shown census projects echo-bearing descriptions without changing raw evidence", async () => {
    const h = await createA3Fixture({ carrier: "allow", change(config) { config.tools.settings.protectedTools = ["task"] } })
    try {
        await h.prepare("msg_repair_description_warm")
        const echo = ["<icm-id>", "msg9999", "</icm-id>"].join("")
        const description = "Audit " + echo, body = "description census body ".repeat(300)
        const rawText = appendCallback(h, body, description)
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        const step = await h.prepare("msg_repair_description_census")
        const requestBytes = JSON.stringify(step.request)
        const identities = step.request.messages.map((message) => ({ message, parts: [...message.content] }))
        const raw = await h.services.toolBridge.readPolicyView(h.sid)
        const source = raw.rawMessages.find((message) => message.info.id === callbackID)!
        assert.ok(source.host && source.parts[0]?.type === "text")
        const rawRow = source.host.row, rawBytes = JSON.stringify(source)
        assert.equal(rawRow.description, description, "the raw description retains its valid echo tag")
        assert.equal(source.parts[0].text, rawText)
        const rawVerdict = classifyAsyncCallbacks(raw.rawMessages).get(callbackID)
        assert.ok(rawVerdict?.kind === "classified", "strict raw admission accepts the producer's unrestricted description")
        assert.equal(rawVerdict.witness.partId, `${callbackID}#0`)
        assert.equal(rawVerdict.witness.canonicalTextSha256, canonicalCallbackTextSha256(rawText))

        const shown = step.request.messages.find((message) => message.id === callbackID)!
        assert.ok(shown.content[0]?.type === "text")
        const shownText = shown.content[0].text
        const shownPrefix = `<subagent sessionID="${childID}" state="completed" description="Audit ">\n`
        assert.equal(shownText, shownPrefix + body + callbackSuffix, "actual Core conversion cleans the header's source text")
        assert.equal(shownText.includes(echo), false)
        assert.equal(shown.content.length, 2, "the separate Core label is still present")
        assert.ok(nativeCallbackSpan(rawRow, rawText), "the original raw grammar remains valid")
        assert.equal(nativeCallbackSpan(rawRow, shownText), null, "RAW admission must not silently accept the cleaned header")
        assert.equal(matchCallbackEnvelope(shownText, childID, "completed"), null, "legacy matching still requires its own grammar")
        const frame = h.services.accounting.getFrame(h.sid)!
        const current = (await frame.classify()).get(callbackID)
        assert.ok(current?.kind === "classified", "the reviewed raw-to-shown floor adapter remains valid")
        assert.equal(current.witness.canonicalTextSha256, rawVerdict.witness.canonicalTextSha256)
        assert.equal(current.value.bodyStart, shownPrefix.length)
        assert.equal(current.value.bodyEnd, shownText.length - callbackSuffix.length)

        assert.ok(state.observationSpine?.kind === "available")
        const occurrence = state.observationSpine.occurrences.find((item) => item.kind === "region" && item.messageId === callbackID)
        assert.ok(occurrence?.kind === "region", "shown-description projection must preserve Native census attribution")
        assert.equal(occurrence.partId, `${callbackID}#0`)
        assert.ok((occurrence.channels["callback-region"] ?? 0) > 0, "the actual body retains callback-region mass")
        assert.ok((occurrence.channels["callback-envelope"] ?? 0) > 0)
        const row = state.observationSpine.messages.find((item) => item.messageId === callbackID)!
        assert.equal(row.columns.regions, occurrence.total)
        assert.equal(row.columns.user, 0)
        assert.equal(row.regionCount, 1)
        assert.deepEqual(matchCallbackEnvelope(shownText, childID, "completed", rawRow),
            { bodyStart: shownPrefix.length, bodyEnd: shownText.length - callbackSuffix.length })
        assert.equal(matchCallbackEnvelope(shownText, childID, "completed", { ...rawRow, description: "Different " + echo }), null,
            "projection is not a universal description-mismatch bypass")
        assert.equal(source.host.row, rawRow)
        assert.equal(JSON.stringify(source), rawBytes, "matching never edits raw row metadata or text")
        assert.equal(JSON.stringify(step.request), requestBytes)
        step.request.messages.forEach((message, index) => {
            assert.equal(message, identities[index].message)
            message.content.forEach((part, partIndex) => assert.equal(part, identities[index].parts[partIndex]))
        })
    } finally { await h.close() }
})

it("Native repair: raw callback provenance rejects a co-tenant body edit and a later raw-source change", async () => {
    const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
    try {
        await h.prepare("msg_repair_changed_warm")
        const original = appendCallback(h, "source proof ".repeat(200))
        const changed = await h.prepare("msg_repair_cotenant", 0, { finish: false, mutate(request) {
            const callback = request.messages.find((message) => message.id === callbackID)!
            const part = callback.content[0]
            assert.ok(part.type === "text" && part.text.includes("source proof"))
            assert.equal(Reflect.set(part, "text", part.text.replace("source proof", "co-tenant rewrite")), true)
        } })
        const changedBytes = JSON.stringify(changed.request)
        const first = (await h.services.accounting.getFrame(h.sid)!.classify()).get(callbackID)
        assert.equal(first?.kind, "not-classified")
        assert.ok(first?.kind === "not-classified" && first.reason === "callback-presentation-mismatch")
        assert.equal(JSON.stringify(changed.request), changedBytes, "ICM does not repair a co-tenant's edited input")

        const stable = await h.prepare("msg_repair_raw_changed", 0, { finish: false })
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal((await frame.classify()).get(callbackID)?.kind, "classified", "same source and current view genuinely match first")
        const raw = h.core.drive.snapshot().rows.find((row) => row.message.id === callbackID)!.message
        assert.equal(raw.type, "synthetic")
        const metadata = raw.metadata
        const changedText = original.replace("source proof", "new raw proof")
        // C0 exposes its input row objects (the same mechanism A3.complete uses).
        // This changes actual fake-Core source input, not a classifier return value.
        assert.equal(Reflect.set(raw, "text", changedText), true)
        assert.equal((await h.context.bodies(h.sid, [callbackID as any], { presented: false }))[0].type, "synthetic")
        const second = (await frame.classify()).get(callbackID)
        assert.ok(second?.kind === "not-classified" && second.reason === "callback-presentation-mismatch")
        assert.equal(Reflect.set(raw, "text", original), true)
        assert.equal(Reflect.set(raw, "metadata", { ...metadata, source: "foreign" }), true)
        assert.notEqual((await frame.classify()).get(callbackID)?.kind, "classified", "a now-foreign raw row cannot borrow an earlier Native witness")
        assert.equal(Reflect.set(raw, "metadata", metadata), true)
        assert.equal(stable.request.messages.find((message) => message.id === callbackID)?.content[0].type, "text")
    } finally { await h.close() }
})

it("Native repair: the optional census row adapts only matching Native evidence and leaves the legacy grammar intact", () => {
    const body = "body\n</subagent>\nstill body"
    const text = callbackPrefix + body + callbackSuffix
    const row = { id: callbackID, type: "synthetic", description: "repair evidence",
        metadata: { source: "subagent", childID, state: "completed" } }
    const span = { bodyStart: callbackPrefix.length, bodyEnd: callbackPrefix.length + body.length }
    assert.deepEqual(matchCallbackEnvelope(text, childID, "completed", row), span)
    assert.equal(matchCallbackEnvelope(text, childID, "completed"), null)
    assert.equal(matchCallbackEnvelope(text, childID, "completed", { ...row, type: "user" }), null)
    assert.equal(matchCallbackEnvelope(text, childID, "completed", { ...row, metadata: { ...row.metadata, source: "foreign" } }), null)
    assert.equal(matchCallbackEnvelope(text, "ses_foreign", "completed", row), null)
    assert.equal(matchCallbackEnvelope(text.replace(`sessionID="${childID}"`, 'sessionID="ses_foreign"'),
        "ses_foreign", "completed", row), null, "even a matching presented foreign claim cannot replace the classified raw child")
    assert.equal(matchCallbackEnvelope(text, childID, "error", row), null)
    assert.equal(matchCallbackEnvelope(text, childID, "completed", { ...row, description: "foreign description" }), null)
    assert.equal(matchCallbackEnvelope(text, childID, "completed", { ...row, description: undefined }), null)
    assert.equal(matchCallbackEnvelope(text, childID, "completed", { ...row, description: 42 as any }), null)
    assert.deepEqual(matchCallbackEnvelope(text, childID, "completed", { ...row,
        metadata: { source: "subagent", state: "completed" } }), span, "a freshly correlated child may fill the producer's omitted child field")
    const prefix = callbackEnvelopePrefix(childID, "completed"), suffix = callbackEnvelopeSuffix("completed")
    assert.deepEqual(matchCallbackEnvelope(prefix + body + suffix, childID, "completed"),
        { bodyStart: prefix.length, bodyEnd: prefix.length + body.length })
    assert.equal(matchCallbackEnvelope(prefix + body + suffix, "ses_foreign", "completed"), null)
})

it("Native repair: failed new-row capture retires coordinates and enumeration, while retries spend no generation or step", async () => {
    const h = await harness()
    try {
        await h.prepare()
        await h.driver.context(h.event("repair-warm"))
        const state = h.services.getState(SESSION)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        await h.driver.context(h.event("repair-good"))
        const coordinate = state.presentationCoordinate
        assert.ok(coordinate && state.observationSpine?.kind === "available")
        assert.notEqual(positionPct(state, "msg_body"), null, "positive: the actual position consumer has a coordinate")
        const browse = () => handleEnumerate({ state, config: h.config, logger: h.logger, args: ["tools"] })
        assert.doesNotMatch(browse().message, /enumerate unavailable/, "positive: the real browser has an observation")
        const generation = state.transformGeneration, steps = state.stepsSinceManagement
        const reconciles = h.reconciles(), writes = h.commits.length
        await h.driver.context(h.event("repair-good"))
        assert.equal(state.transformGeneration, generation)
        assert.equal(state.stepsSinceManagement, steps)
        assert.equal(h.reconciles(), reconciles)
        assert.equal(h.commits.length, writes, "retry does not write K8 again")

        const view = h.context.view
        let failedReads = 0
        assert.equal(Reflect.set(h.context, "view", async () => {
            failedReads++
            throw new Error("repair Core view refusal")
        }), true)
        await h.driver.context(h.event("repair-failed"))
        assert.ok(failedReads > 0 && h.logs.includes("ICM row capture failed; row consumed"))
        assert.equal(state.transformGeneration, generation + 1, "admission precedes the failing capture")
        assert.equal(state.presentationCoordinate, coordinate, "the consumer must reject a genuinely retained old object")
        assert.equal(currentPresentationCoordinate(state), null)
        assert.equal(positionPct(state, "msg_body"), null)
        assert.match(browse().message, /enumerate unavailable/, "the failed capture cannot leave stale observation authority")
        const failedGeneration = state.transformGeneration, failedSteps = state.stepsSinceManagement
        const failedReconciles = h.reconciles(), failures = failedReads
        await h.driver.context(h.event("repair-failed"))
        assert.equal(state.transformGeneration, failedGeneration)
        assert.equal(state.stepsSinceManagement, failedSteps)
        assert.equal(h.reconciles(), failedReconciles)
        assert.equal(failedReads, failures, "the failed row replays its captured empty result")
        assert.equal(currentPresentationCoordinate(state), null)
        assert.equal(Reflect.set(h.context, "view", view), true)
        await h.driver.context(h.event("repair-recovered"))
        assert.equal(state.transformGeneration, failedGeneration + 1)
        assert.ok(currentPresentationCoordinate(state))
        assert.doesNotMatch(browse().message, /enumerate unavailable/)
    } finally { await h.close() }
})

it("CP-ctx-087 T-3c: a management render with every staging tool disabled records no view, and enumerate says what recording needs; enabling one records it", async () => {
    const h = await harness()
    try {
        await h.prepare()
        await h.driver.context(h.event("t3c-warm"))
        const state = h.services.getState(SESSION)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        const browse = () => handleEnumerate({ state, config: h.config, logger: h.logger, args: ["tools"] })
        const tools = h.config.tools
        const saved = { prune: tools.prune.permission, distill: tools.distill.permission, compress: tools.compress.permission }
        try {
            tools.prune.permission = tools.distill.permission = tools.compress.permission = "deny"
            await h.driver.context(h.event("t3c-denied"))
            assert.equal(state.contextAwareness.managementPhaseActive, true, "PREMISE: the phase stays open")
            assert.equal(state.observationSpine, null, "with no staging tool enabled, the management render records nothing")
            const denied = browse()
            assert.equal(denied.success, true)
            assert.equal(denied.message, `enumerate unavailable (no observation captured yet): ${NO_OBSERVATION_GUIDANCE}`)
            // CONTROL: the same render with one staging tool enabled records the view.
            tools.compress.permission = saved.compress
            await h.driver.context(h.event("t3c-one"))
            assert.equal((state.observationSpine as { kind?: string } | null)?.kind, "available", "one enabled staging tool is enough to record")
            assert.doesNotMatch(browse().message, /enumerate unavailable/)
        } finally {
            tools.prune.permission = saved.prune
            tools.distill.permission = saved.distill
            tools.compress.permission = saved.compress
        }
    } finally { await h.close() }
})

it("Native repair: failed accepted-floor suffix retires the old observation without advancing the row generation", async () => {
    const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 0
            config.contextAwareness.accumulationInterval.optimize = 10000000
            config.contextAwareness.overflowProtection.excludedTools = ["read"]
        } })
    try {
        h.window(50000)
        await h.prepare("msg_repair_suffix_warm")
        appendCallback(h, "floor observation body ".repeat(20000))
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = "optimization-checkpoint"
        const step = await h.prepare("msg_repair_suffix", 0, { finish: false })
        assert.ok(currentPresentationCoordinate(state), "ordinary capture is current before the floor")
        assert.ok(state.observationSpine?.kind === "available", "a genuinely usable pre-floor census must be retired too")
        assert.doesNotMatch(handleEnumerate({ state, config: h.config, logger: h.toolContext.logger, args: ["tools"] }).message,
            /enumerate unavailable/)
        const accepted = await h.floor(step)
        assert.equal(accepted.floor.accepted, "commit")
        await h.core.drive.preRender({ ...step.f, revision: h.core.drive.snapshot().revision })
        assert.ok(h.services.floorFacts(h.sid)?.acceptedReceipts.length, "real proof/adoption precedes the attempted suffix")
        const generation = state.transformGeneration, steps = state.stepsSinceManagement
        const presented = h.core.drive.present({}, step.f.model)
        const converted = h.host.convert(presented.rows.map((row) => row.message),
            h.core.drive.snapshot().rows.map((row) => row.message), presented.labels, step.f.model)
        const event = { ...step.event, messages: converted.messages, system: [step.event.system[0]], tail: [] }
        let failures = 0
        assert.equal(Reflect.set(h.context, "view", async () => {
            failures++
            throw new Error("repair post-floor view refusal")
        }), true)
        await h.runtime.driver.context(event)
        assert.ok(failures > 0 && h.logs.some((entry) => entry.message === "ICM row capture failed; row consumed" && entry.data.afterFloor))
        assert.equal(state.transformGeneration, generation)
        assert.equal(state.stepsSinceManagement, steps)
        assert.equal(currentPresentationCoordinate(state), null, "the accepted floor changed what the old coordinate described")
        assert.match(handleEnumerate({ state, config: h.config, logger: h.toolContext.logger, args: ["tools"] }).message,
            /enumerate unavailable/)
        const reads = failures
        await h.runtime.driver.context({ ...event, system: [step.event.system[0]], tail: [] })
        assert.equal(failures, reads)
        assert.equal(state.transformGeneration, generation)
        assert.equal(state.stepsSinceManagement, steps)
    } finally { await h.close() }
})

it("Native repair: flat overflow diagnostics describe the already-computed current frame, not an earlier request", async () => {
    const h = await createA3Fixture({ carrier: "allow", model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
    try {
        const routes = diagnosticRoutes(h)
        const projections = () => h.logs.filter((entry) => entry.message === "Overflow projection")
        h.append({ id: "msg_repair_media", type: "user", text: "image input",
            files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" } }] })
        await h.prepare("msg_repair_projection")
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.ok(frame.projection && h.state().nextRequestEstimate, "actual positive kernel result")
        assert.equal(projections().length, 1)
        const fields = projections()[0].data
        for (const [key, value] of Object.entries(frame.projection.components)) {
            assert.equal(typeof fields[key], "number", key)
            assert.equal(fields[key], value, key)
        }
        assert.equal(fields.nextRequestEstimate, frame.figure)
        assert.equal(fields.nextRequestEstimate, h.state().nextRequestEstimate!.count)
        assert.ok(frame.projection.components.imageMediaTokens > 0, "the actual host-converted media term discriminates N from the base")
        assert.notEqual(frame.figure, frame.projection.components.baseTokens)
        assert.equal(fields.projectedTokens, frame.projection.projected)
        assert.equal(fields.overflowTokenizer, frame.counter.kind)
        assert.deepEqual(routes.filter((entry) => entry.message === "Overflow projection"),
            [{ sessionID: h.sid, message: "Overflow projection" }])
        const count = projections().length
        await h.prepare("msg_repair_no_reading", 0, { reading: null })
        const bootstrap = h.services.accounting.getFrame(h.sid)!
        assert.equal(bootstrap.reading, undefined)
        assert.ok(bootstrap.projection, "R88's current full view replaces the obsolete no-reading zero")
        assert.equal(bootstrap.projection.components.baseTokens, 0)
        assert.equal(projections().length, count + 1, "the log describes the new actual full projection, not the old measured frame")
        assert.equal(projections().at(-1)!.data.projectedTokens, bootstrap.projection.projected)
        // R88 full-counts a missing reading, but R71 retains the genuine in-epoch
        // zero-usage case. Obtain both its row and binding from the actual fixture.
        await h.prepare("msg_repair_zero_reading")
        const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        await h.complete("msg_repair_zero_reading", undefined, [{ type: "text", text: "zero usage" }], { tokens })
        h.core.drive.reading({ assistantMessageID: "msg_repair_zero_reading" as any, tokens })
        const zero = await h.reading()
        assert.ok(zero && zero.revision !== undefined)
        assert.ok(zero.seq > (await h.core.domain.view(h.sid, { presented: false })).enrolledSeq!)
        assert.equal(zero.tokens.input + zero.tokens.output + zero.tokens.cache.read + zero.tokens.cache.write, 0)
        const beforeZero = projections().length
        await assert.doesNotReject(() => h.prepare("msg_repair_zero_usage", 0, { reading: zero }))
        const empty = h.services.accounting.getFrame(h.sid)!
        assert.equal(empty.reading?.assistantMessageID, zero.assistantMessageID)
        assert.equal(empty.figure, 0)
        assert.equal(empty.projection, null)
        assert.equal(projections().length, beforeZero, "a matching frame with no projection has no diagnostic to publish")
    } finally { await h.close() }
})
