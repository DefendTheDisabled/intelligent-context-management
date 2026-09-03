import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import {
    ASYNC_CALLBACK_STATES,
    DECLINED_PRIOR_OUTPUT,
    admitStructuralCandidate,
    bodyTagForState,
    buildRawBackgroundTaskIndex,
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    canonicalCallbackTextSha256,
    classifyAsyncCallbacks,
    classifyAsyncTaskReturnPart,
    declinedPriorOutputPrefix,
    deriveAsyncTaskEpisodePairings,
    matchCallbackEnvelope,
    taskStartStubPrefix,
} from "../lib/messages/async-task-return.js"

// ================================================================================
// CP-040 lane 4b — the three-step witness, correlation, one-to-one pairing, the
// retryable race, the three templates, and the decline discriminator.
//
// §13.2 BINDS THIS FILE: every byte-level assertion runs against REAL RENDERED
// BYTES captured by EXECUTING OpenCode's own `session/task-return.ts`, committed at
// tests/fixtures/opencode-task-return-envelopes.json. Nothing here is asserted
// against a string transcribed from the CP — a template-vs-template comparison
// passes while both are wrong together, which is exactly how the pre-Revision-8
// classifier came to match nothing.
// ================================================================================

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"))

const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

/**
 * The INDEPENDENTLY STORED hash of a fixture case — the oracle for any assertion about the
 * witness's `canonicalTextSha256`.
 *
 * Deriving that expectation by calling `canonicalCallbackTextSha256` — the production helper
 * under test — is the "expectation moves with the bug" failure: change the hash domain and the
 * assertion changes with it, so the test reports green while pinning nothing. This value comes
 * from the capture file instead, and §0 above verifies it against a fresh `createHash` over the
 * case's own bytes, so the oracle is itself checked before it is trusted.
 */
const recordedSha = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    assert.ok(
        typeof found.sha256 === "string" && found.sha256.length === 64,
        `fixture case "${name}" carries no usable recorded sha256`,
    )
    return found.sha256
}

const STARTED_STUB = bytes("running.started")
const UPDATED_STUB = bytes("running.updated")

let partSeq = 0
const partId = () => `prt_fixture${String(++partSeq).padStart(20, "0")}`

const callbackMessage = (
    text: string,
    over: { id?: string; partId?: string; synthetic?: boolean; ignored?: boolean; extraParts?: any[]; role?: string } = {},
): any => ({
    info: {
        id: over.id ?? `msg_callback${String(++partSeq).padStart(18, "0")}`,
        role: over.role ?? "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    parts: [
        {
            id: over.partId ?? partId(),
            type: "text",
            synthetic: over.synthetic ?? true,
            ...(over.ignored === undefined ? {} : { ignored: over.ignored }),
            text,
        },
        ...(over.extraParts ?? []),
    ],
})

const taskStartMessage = (
    over: {
        callId?: string
        childSessionId?: string
        parentSessionId?: string
        description?: string
        output?: string
        status?: string
        metadata?: any
    } = {},
): any => {
    const child = over.childSessionId ?? CHILD
    return {
        info: {
            id: `msg_assistant${String(++partSeq).padStart(17, "0")}`,
            role: "assistant",
            sessionID: over.parentSessionId ?? PARENT,
            time: { created: 1_756_000_050_000 },
        },
        parts: [
            {
                id: partId(),
                type: "tool",
                tool: "task",
                callID: over.callId ?? `toolu_start${++partSeq}`,
                state: {
                    status: over.status ?? "completed",
                    input: { description: over.description ?? "run the analysis" },
                    metadata:
                        over.metadata === undefined
                            ? {
                                  background: true,
                                  sessionId: child,
                                  jobId: child,
                                  parentSessionId: over.parentSessionId ?? PARENT,
                              }
                            : over.metadata,
                    output: over.output ?? STARTED_STUB,
                },
            },
        ],
    }
}

const ordinaryUserMessage = (text: string): any => ({
    info: {
        id: `msg_human${String(++partSeq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_000_000 },
    },
    parts: [{ id: partId(), type: "text", text }],
})

const classifyOne = (messages: any[], callbackMessageId: string) => {
    const outcomes = classifyAsyncCallbacks(messages)
    return outcomes.get(callbackMessageId)
}

// ================================================================================
// 0. Fixture integrity — the instrument checks itself before it is trusted.
// ================================================================================
describe("CP-040 4b — captured-bytes fixture integrity", () => {
    it("every recorded sha256 matches a fresh hash of its own text", () => {
        assert.ok(FIXTURE.cases.length >= 13, "fixture is unexpectedly small")
        for (const c of FIXTURE.cases) {
            const fresh = createHash("sha256").update(c.text, "utf8").digest("hex")
            assert.equal(fresh, c.sha256, `fixture case "${c.name}" text no longer matches its recorded hash`)
            assert.equal(Buffer.byteLength(c.text, "utf8"), c.byteLength, `byteLength drift on "${c.name}"`)
        }
    })

    it("NEGATIVE CONTROL: a mutated text fails the same integrity check", () => {
        const c = FIXTURE.cases[0]
        const mutated = c.text + " "
        assert.notEqual(createHash("sha256").update(mutated, "utf8").digest("hex"), c.sha256)
    })

    it("records the render-path provenance §13.2 requires re-pinning against", () => {
        assert.match(FIXTURE._provenance.renderPath, /session\/task-return\.ts$/)
        assert.match(FIXTURE._provenance.openCodeHead, /^[0-9a-f]{40}$/)
    })
})

// ================================================================================
// 1. The three templates, asserted against real rendered bytes.
// ================================================================================
describe("CP-040 4b — three terminal templates vs real rendered bytes", () => {
    const terminal: Array<[string, string]> = [
        ["completed.plain", "completed"],
        ["error.E2_raw", "error"],
        ["cancelled.plain", "cancelled"],
    ]

    for (const [name, state] of terminal) {
        it(`${state}: real bytes carry the module's prefix and suffix exactly`, () => {
            const text = bytes(name)
            assert.ok(text.startsWith(callbackEnvelopePrefix(CHILD, state as any)), `${name} prefix mismatch`)
            assert.ok(text.endsWith(callbackEnvelopeSuffix(state as any)), `${name} suffix mismatch`)
        })
    }

    it("NEGATIVE CONTROL: the same assertion fails when the template is wrong", () => {
        // Without this, a template that matched NOTHING would still let the three
        // assertions above pass vacuously if they were written loosely.
        assert.ok(!bytes("completed.plain").startsWith(callbackEnvelopePrefix(CHILD, "error")))
        assert.ok(!bytes("completed.plain").startsWith(callbackEnvelopePrefix("ses_wrong", "completed")))
        assert.ok(!bytes("error.E2_raw").endsWith(callbackEnvelopeSuffix("completed")))
    })

    it("the three templates partition the space — at most one matches any envelope", () => {
        for (const name of ["completed.plain", "error.E2_raw", "cancelled.plain", "completed.degraded_warning"]) {
            const text = bytes(name)
            const hits = ASYNC_CALLBACK_STATES.filter((s) => matchCallbackEnvelope(text, CHILD, s) !== null)
            assert.equal(hits.length, 1, `${name} matched ${hits.length} templates: ${hits.join(",")}`)
        }
    })

    it("state → tag is NOT a bijection: error and cancelled share task_error", () => {
        assert.equal(bodyTagForState("completed"), "task_result")
        assert.equal(bodyTagForState("error"), "task_error")
        assert.equal(bodyTagForState("cancelled"), "task_error")
        // Which is why the STATE literal, not the tag, is what discriminates B from C.
        assert.notEqual(callbackEnvelopePrefix(CHILD, "error"), callbackEnvelopePrefix(CHILD, "cancelled"))
        assert.equal(callbackEnvelopeSuffix("error"), callbackEnvelopeSuffix("cancelled"))
    })

    it("the notification-owning start stub matches real bytes and excludes 'Async task updated'", () => {
        assert.ok(STARTED_STUB.startsWith(taskStartStubPrefix(CHILD)))
        assert.ok(!UPDATED_STUB.startsWith(taskStartStubPrefix(CHILD)))
    })
})

// ================================================================================
// 2. Step 1 — structural admission, and the single-hole body derivation.
// ================================================================================
describe("CP-040 4b — step 1 structural admission", () => {
    it("admits a real completed callback and fixes the body offsets from the template", () => {
        const text = bytes("completed.plain")
        const msg = callbackMessage(text)
        const result = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(result.kind, "admitted")
        if (result.kind !== "admitted") return
        assert.equal(result.envelope.claimedChildSessionId, CHILD)
        assert.equal(result.envelope.state, "completed")
        assert.equal(result.envelope.bodyTag, "task_result")
        assert.equal(text.slice(result.envelope.bodyStart, result.envelope.bodyEnd), "Child answer body.")
    })

    it("E1 (classified failure: cause + task_evidence + recovery) admits with the whole interior", () => {
        const text = bytes("error.E1_classified")
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind, "admitted")
        if (r.kind !== "admitted") return
        const body = text.slice(r.envelope.bodyStart, r.envelope.bodyEnd)
        assert.ok(body.startsWith("Task child stopped with an Assistant error."))
        assert.ok(body.includes("task_evidence={"))
        assert.ok(body.endsWith("if more evidence is needed."))
        // CP-028's escaping nuance: `task_evidence=` lines escape `<` to \u003c while ordinary
        // body text does not. No template depends on either behaviour.
        assert.ok(body.includes("\\u003c"))
    })

    it("E2 (raw job error: no task_evidence, no recovery line) admits — same state and tag, different interior", () => {
        const text = bytes("error.E2_raw")
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind, "admitted")
        if (r.kind !== "admitted") return
        const body = text.slice(r.envelope.bodyStart, r.envelope.bodyEnd)
        assert.equal(body, "Task failed")
        assert.ok(!body.includes("task_evidence"))
    })

    it("a completed interior carrying a task_evidence= line admits intact", () => {
        const text = bytes("completed.evidence_line")
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind, "admitted")
        if (r.kind !== "admitted") return
        assert.ok(text.slice(r.envelope.bodyStart, r.envelope.bodyEnd).includes("task_evidence={"))
    })

    it("a nested <task_warning> element inside the region admits intact", () => {
        const text = bytes("completed.degraded_warning")
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind, "admitted")
        if (r.kind !== "admitted") return
        assert.ok(text.slice(r.envelope.bodyStart, r.envelope.bodyEnd).includes("<task_warning>"))
    })

    it("ADVERSARIAL BODY: closing tags, a complete lookalike envelope and a task_evidence= line steer nothing", () => {
        const text = bytes("completed.adversarial_body")
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind, "admitted")
        if (r.kind !== "admitted") return
        const body = text.slice(r.envelope.bodyStart, r.envelope.bodyEnd)
        // The body BEGINS with a closing tag and CONTAINS a whole envelope. A first-match or
        // tag-searching implementation would slice at the wrong place; the template does not.
        assert.ok(body.startsWith("</task_result>"))
        assert.ok(body.includes('<task id="ses_fake0000000000000000000000000000" state="completed">'))
        assert.ok(body.endsWith('task_evidence={"task_id":"spoof"}'))
        // And the whole envelope reconstructs byte-exactly from prefix + body + suffix.
        assert.equal(callbackEnvelopePrefix(CHILD, "completed") + body + callbackEnvelopeSuffix("completed"), text)
    })

    describe("negatives — every one fails closed", () => {
        const reject = (msg: any, why: string) => {
            const r = admitStructuralCandidate(msg, msg.parts[0])
            assert.equal(r.kind, "rejected", why)
            return r.kind === "rejected" ? r.reason : ""
        }

        it("running (a <task_status> body) is not a callback — it takes the ordinary tool path", () => {
            assert.equal(reject(callbackMessage(STARTED_STUB), "running"), "non-terminal-state")
        })

        it("wrong state/tag pairing: cancelled carrying <task_result>", () => {
            const text = bytes("cancelled.plain").replace("<task_error>", "<task_result>").replace("</task_error>", "</task_result>")
            assert.equal(reject(callbackMessage(text), "cancelled+task_result"), "envelope-mismatch")
        })

        it("wrong state/tag pairing: completed carrying <task_error>", () => {
            const text = bytes("completed.plain").replace("<task_result>", "<task_error>").replace("</task_result>", "</task_error>")
            assert.equal(reject(callbackMessage(text), "completed+task_error"), "envelope-mismatch")
        })

        it("leading bytes", () => {
            assert.equal(reject(callbackMessage("x" + bytes("completed.plain")), "leading"), "no-envelope-header")
        })

        it("trailing bytes", () => {
            assert.equal(reject(callbackMessage(bytes("completed.plain") + "\n"), "trailing"), "envelope-mismatch")
        })

        it("TRUNCATED: a missing body line makes prefix and suffix OVERLAP — the length guard fails it closed", () => {
            const text = `<task id="${CHILD}" state="completed">\n<task_result>\n</task_result>\n</task>`
            // Both halves are individually true; only the length guard separates them.
            assert.ok(text.startsWith(callbackEnvelopePrefix(CHILD, "completed")))
            assert.ok(text.endsWith(callbackEnvelopeSuffix("completed")))
            assert.equal(matchCallbackEnvelope(text, CHILD, "completed"), null)
            assert.equal(reject(callbackMessage(text), "truncated"), "envelope-mismatch")
        })

        it("an EMPTY body still admits — it IS producible, and it is one byte longer than the truncated shape", () => {
            const empty = callbackEnvelopePrefix(CHILD, "completed") + "" + callbackEnvelopeSuffix("completed")
            const truncated = `<task id="${CHILD}" state="completed">\n<task_result>\n</task_result>\n</task>`
            assert.equal(empty.length, truncated.length + 1, "the two shapes differ by exactly the overlap byte")
            const m = matchCallbackEnvelope(empty, CHILD, "completed")
            assert.ok(m, "an empty body must admit")
            assert.equal(empty.slice(m!.bodyStart, m!.bodyEnd), "")
            assert.equal(matchCallbackEnvelope(truncated, CHILD, "completed"), null, "the truncated shape must not")
        })

        it("not synthetic", () => {
            assert.equal(reject(callbackMessage(bytes("completed.plain"), { synthetic: false }), "sync"), "not-synthetic")
        })

        it("ignored part", () => {
            assert.equal(reject(callbackMessage(bytes("completed.plain"), { ignored: true }), "ign"), "ignored-part")
        })

        it("assistant role", () => {
            assert.equal(reject(callbackMessage(bytes("completed.plain"), { role: "assistant" }), "role"), "not-user-role")
        })

        it("malformed PartID (structural check only — not a persistence claim)", () => {
            assert.equal(reject(callbackMessage(bytes("completed.plain"), { partId: "nope" }), "id"), "malformed-part-id")
        })

        it("ordinary human lookalike text", () => {
            assert.equal(
                reject(callbackMessage("please read <task id=...> and summarise"), "human"),
                "no-envelope-header",
            )
        })

        it("PLUGIN PREPEND that displaces the genuine callback from position 0 — a denial of service, not a forgery", () => {
            const msg = callbackMessage("a plugin's injected note", {
                extraParts: [{ id: partId(), type: "text", synthetic: true, text: bytes("completed.plain") }],
            })
            const r = admitStructuralCandidate(msg, msg.parts[1])
            assert.equal(r.kind, "rejected")
            assert.equal(r.kind === "rejected" ? r.reason : "", "not-first-part")
        })

        it("TEXT/PLAIN EXPANSION: a bare byte-perfect envelope AFTER its synthetic Read wrapper never gains authority", () => {
            // The expansion inserts a fixed synthetic wrapper BEFORE the bare output, so a
            // "last part" rule would NOT close this vector. Only the first-part rule does.
            const msg = callbackMessage("Called the Read tool with the following input: {...}", {
                extraParts: [{ id: partId(), type: "text", synthetic: true, text: bytes("completed.plain") }],
            })
            const outcome = classifyOne([taskStartMessage(), msg], msg.info.id)
            assert.equal(outcome, undefined, "the message must not even become a candidate")
        })
    })
})

// ================================================================================
// 3. The decline discriminator — a THIRD outcome, neither positive nor negative.
// ================================================================================
describe("CP-040 4b — the decline discriminator", () => {
    it("error-with-prior-output reaches the DECLINE, not classification and not a bare negative", () => {
        const text = bytes("error.E1_prior")
        assert.ok(text.startsWith(declinedPriorOutputPrefix(CHILD, "error")))
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind, "rejected")
        assert.equal(r.kind === "rejected" ? r.reason : "", DECLINED_PRIOR_OUTPUT)
    })

    it("cancelled-with-prior-output reaches the DECLINE", () => {
        const text = bytes("cancelled.prior")
        assert.ok(text.startsWith(declinedPriorOutputPrefix(CHILD, "cancelled")))
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind === "rejected" ? r.reason : "", DECLINED_PRIOR_OUTPUT)
    })

    it("the decline is DISTINGUISHABLE from a not-found at the snapshot level", () => {
        // §10.3: a matrix with only two outcomes would silently fold these into "negative"
        // and lose exactly the property the decline is for.
        const declined = callbackMessage(bytes("cancelled.prior"))
        const ordinary = ordinaryUserMessage("just a human turn")
        const outcomes = classifyAsyncCallbacks([taskStartMessage(), declined, ordinary])
        const d = outcomes.get(declined.info.id)
        assert.equal(d?.kind, "not-classified")
        assert.equal(d?.kind === "not-classified" ? d.reason : "", DECLINED_PRIOR_OUTPUT)
        assert.equal(outcomes.get(ordinary.info.id), undefined, "an ordinary host turn is absent, not negative")
    })

    it("THE NESTING PREMISE the decline rests on: task_prior_output's interior is a COMPLETE envelope, uncapped in depth", () => {
        const nested = bytes("cancelled.prior_nested_envelope")
        const open = declinedPriorOutputPrefix(CHILD, "cancelled")
        assert.ok(nested.startsWith(open))
        const interior = nested.slice(open.length)
        // The interior itself opens a complete envelope, which itself carries prior output.
        assert.ok(interior.startsWith(`<task id="${CHILD}" state="cancelled">`))
        assert.equal((nested.match(/<task_prior_output>/g) ?? []).length, 2)
        assert.equal((nested.match(/<task id=/g) ?? []).length, 3)
    })

    it("a `completed` envelope carrying prior output is an ordinary REJECT — the render path cannot produce it", () => {
        const text = `<task id="${CHILD}" state="completed">\n<task_prior_output>\nx\n</task_prior_output>\n<task_result>\ny\n</task_result>\n</task>`
        const msg = callbackMessage(text)
        const r = admitStructuralCandidate(msg, msg.parts[0])
        assert.equal(r.kind === "rejected" ? r.reason : "", "envelope-mismatch")
    })
})

// ================================================================================
// 4. Step 2 — correlation and one-to-one episode pairing.
// ================================================================================
describe("CP-040 4b — step 2 correlation and one-to-one pairing", () => {
    it("a genuine callback with exactly one preceding notification-owning start PAIRS", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([taskStartMessage({ callId: "toolu_A" }), cb], cb.info.id)
        assert.equal(outcome?.kind, "classified")
        if (outcome?.kind !== "classified") return
        assert.equal(outcome.value.sourceTaskCallId, "toolu_A")
        assert.equal(outcome.value.childSessionId, CHILD)
    })

    describe("source predicates — each conjunct is read from the SOURCE part, never the candidate", () => {
        const failsClosed = (start: any, why: string) => {
            const cb = callbackMessage(bytes("completed.plain"))
            const outcome = classifyOne([start, cb], cb.info.id)
            assert.equal(outcome?.kind, "not-classified", why)
        }

        it("background absent", () =>
            failsClosed(
                taskStartMessage({ metadata: { sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT } }),
                "no background flag",
            ))
        it("background false", () =>
            failsClosed(
                taskStartMessage({
                    metadata: { background: false, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
                }),
                "background false",
            ))
        it("jobId missing", () =>
            failsClosed(
                taskStartMessage({ metadata: { background: true, sessionId: CHILD, parentSessionId: PARENT } }),
                "no jobId",
            ))
        it("sessionId !== jobId", () =>
            failsClosed(
                taskStartMessage({
                    metadata: { background: true, sessionId: CHILD, jobId: "ses_other", parentSessionId: PARENT },
                }),
                "unequal ids",
            ))
        it("child SessionID mismatch", () => failsClosed(taskStartMessage({ childSessionId: "ses_different" }), "child"))
        it("parentSessionId mismatch", () =>
            failsClosed(
                taskStartMessage({
                    metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: "ses_elsewhere" },
                }),
                "parent",
            ))
        it("only source is 'Async task updated' — an extension does not own the notifier", () =>
            failsClosed(taskStartMessage({ output: UPDATED_STUB }), "updated stub"))
    })

    it("a source that is FINALIZED AND DISQUALIFIED is a decided negative, never a pending retry", () => {
        // The distinction the in-flight predicate has to draw: `background: false` on a COMPLETED
        // start is not "not yet finalized", it is finalized and wrong. Reporting it as retryable
        // would promise a resolution that can never arrive.
        const cb = callbackMessage(bytes("completed.plain"))
        const disqualified = taskStartMessage({
            metadata: { background: false, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
        })
        const outcome = classifyOne([disqualified, cb], cb.info.id)
        assert.equal(outcome?.kind, "not-classified")
        assert.equal(outcome?.kind === "not-classified" ? outcome.reason : "", "unpaired-none")
    })

    it("source FOLLOWS the callback → fails closed", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([cb, taskStartMessage()], cb.info.id)
        assert.equal(outcome?.kind, "not-classified")
        assert.equal(outcome?.kind === "not-classified" ? outcome.reason : "", "unpaired-none")
    })

    it("TWO unmatched starts for one callback → ambiguous, fails closed", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([taskStartMessage({ callId: "toolu_A" }), taskStartMessage({ callId: "toolu_B" }), cb], cb.info.id)
        assert.equal(outcome?.kind, "not-classified")
        assert.equal(outcome?.kind === "not-classified" ? outcome.reason : "", "unpaired-ambiguous")
    })

    it("ONE start claimed by TWO callbacks (duplicate delivery): the first consumes it, the second fails closed", () => {
        const first = callbackMessage(bytes("completed.plain"))
        const second = callbackMessage(bytes("completed.plain"))
        const outcomes = classifyAsyncCallbacks([taskStartMessage({ callId: "toolu_A" }), first, second])
        assert.equal(outcomes.get(first.info.id)?.kind, "classified")
        const dup = outcomes.get(second.info.id)
        assert.equal(dup?.kind, "not-classified")
        assert.equal(dup?.kind === "not-classified" ? dup.reason : "", "unpaired-none")
    })

    it("TWO SEQUENTIAL EPISODES reusing the child SessionID pair one-to-one and stably", () => {
        const cb1 = callbackMessage(bytes("completed.plain"))
        const cb2 = callbackMessage(bytes("cancelled.plain"))
        const outcomes = classifyAsyncCallbacks([
            taskStartMessage({ callId: "toolu_first" }),
            cb1,
            taskStartMessage({ callId: "toolu_second" }),
            cb2,
        ])
        const a = outcomes.get(cb1.info.id)
        const b = outcomes.get(cb2.info.id)
        assert.equal(a?.kind, "classified")
        assert.equal(b?.kind, "classified")
        assert.equal(a?.kind === "classified" ? a.value.sourceTaskCallId : "", "toolu_first")
        assert.equal(b?.kind === "classified" ? b.value.sourceTaskCallId : "", "toolu_second")
        assert.equal(b?.kind === "classified" ? b.value.state : "", "cancelled")
    })

    it("TWO CALLBACK-LIKE PARTS in one message → ambiguous, fails the message closed", () => {
        const cb = callbackMessage(bytes("completed.plain"), {
            extraParts: [{ id: partId(), type: "text", synthetic: true, text: bytes("cancelled.plain") }],
        })
        const outcome = classifyOne([taskStartMessage(), cb], cb.info.id)
        assert.equal(outcome?.kind, "not-classified")
        assert.equal(outcome?.kind === "not-classified" ? outcome.reason : "", "second-callback-part")
    })

    it("an appended synthetic REMINDER co-part does not disturb classification", () => {
        const cb = callbackMessage(bytes("completed.plain"), {
            extraParts: [{ id: partId(), type: "text", synthetic: true, text: "<system-reminder>stay on task</system-reminder>" }],
        })
        assert.equal(classifyOne([taskStartMessage(), cb], cb.info.id)?.kind, "classified")
    })

    it("a source Task in a DIFFERENT parent session cannot pair", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const other = taskStartMessage({ parentSessionId: "ses_otherparent" })
        assert.equal(classifyOne([other, cb], cb.info.id)?.kind, "not-classified")
    })

    it("PUBLIC METADATA SPOOF fails closed BECAUSE CORRELATION FAILS — not because of producer class", () => {
        // §10.3: what step 2 defeats is a METADATA-ONLY forgery — background metadata is read
        // from the Task start part, never from the candidate, so spoofed candidate metadata is
        // consulted by nothing. It does NOT defeat the actor class.
        const spoof = callbackMessage(bytes("completed.plain"))
        ;(spoof.parts[0] as any).metadata = { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT }
        const outcome = classifyOne([spoof], spoof.info.id)
        assert.equal(outcome?.kind, "not-classified")
        assert.equal(outcome?.kind === "not-classified" ? outcome.reason : "", "unpaired-none")
    })

    it("buildRawBackgroundTaskIndex ignores non-task tool parts", () => {
        const read = taskStartMessage()
        read.parts[0].tool = "read"
        const index = buildRawBackgroundTaskIndex([read])
        assert.equal(index.startsByChildSessionId.size, 0)
    })
})

// ================================================================================
// 5. The retryable race.
// ================================================================================
describe("CP-040 4b — the fast-callback retryable race", () => {
    const unfinalizedStart = () =>
        taskStartMessage({
            status: "running",
            output: undefined,
            metadata: { sessionId: CHILD, parentSessionId: PARENT },
        })

    it("exactly one plausible non-finalized preceding source → retryable, with NO authority granted", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([unfinalizedStart(), cb], cb.info.id)
        assert.equal(outcome?.kind, "retryable")
        assert.equal(outcome?.kind === "retryable" ? outcome.reason : "", "source-task-not-finalized")
        // A retryable candidate gains no temporary authority: no classification, so no region.
        assert.ok(!("value" in (outcome as any)))
    })

    it("retryable is NOT a permanent negative — a later snapshot with the started stub classifies", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const before = classifyOne([unfinalizedStart(), cb], cb.info.id)
        assert.equal(before?.kind, "retryable")
        const after = classifyOne([taskStartMessage({ callId: "toolu_A" }), cb], cb.info.id)
        assert.equal(after?.kind, "classified")
    })

    it("a source that finalizes INCONSISTENTLY becomes an ordinary fail-closed negative", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const inconsistent = taskStartMessage({
            metadata: { background: true, sessionId: CHILD, jobId: "ses_mismatched", parentSessionId: PARENT },
        })
        const outcome = classifyOne([inconsistent, cb], cb.info.id)
        assert.equal(outcome?.kind, "not-classified")
    })

    it("a source that DISAPPEARS becomes an ordinary fail-closed negative", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        assert.equal(classifyOne([cb], cb.info.id)?.kind, "not-classified")
    })

    it("TWO plausible non-finalized sources → not retryable; permanent fail-closed for this snapshot", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([unfinalizedStart(), unfinalizedStart(), cb], cb.info.id)
        assert.equal(outcome?.kind, "not-classified")
        assert.equal(outcome?.kind === "not-classified" ? outcome.reason : "", "unpaired-none")
    })

    it("a FINALIZED owner wins over a co-present unfinalized source", () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([taskStartMessage({ callId: "toolu_A" }), unfinalizedStart(), cb], cb.info.id)
        assert.equal(outcome?.kind, "classified")
    })
})

// ================================================================================
// 6. Step 3 — the witness, constructed and never supplied.
// ================================================================================
describe("CP-040 4b — step 3 witness construction", () => {
    const classifiedFixture = () => {
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([taskStartMessage({ callId: "toolu_A" }), cb], cb.info.id)
        assert.equal(outcome?.kind, "classified")
        return { cb, outcome: outcome as Extract<typeof outcome, { kind: "classified" }> }
    }

    it("the witness is the DERIVED conjunction of steps 1 and 2", () => {
        const { cb, outcome } = classifiedFixture()
        assert.deepEqual(outcome.witness, {
            parentSessionId: PARENT,
            parentMessageId: cb.info.id,
            partId: cb.parts[0].id,
            childSessionId: CHILD,
            sourceTaskCallId: "toolu_A",
            // The INDEPENDENTLY STORED hash, not `canonicalCallbackTextSha256(...)`. Deriving
            // the expectation through the helper under test lets it move with the bug.
            canonicalTextSha256: recordedSha("completed.plain"),
            pairing: "one-to-one",
            trustBoundary: "cooperative-plugin",
        })
    })

    it("REGRESSION GUARD on the three steps' parameter counts (NOT a proof of acyclicity)", () => {
        // WHAT THIS DOES AND DOES NOT ESTABLISH — corrected after the Tier-B wave-end audit.
        //
        // It previously read "ACYCLICITY IS CHECKABLE BY READING THE SIGNATURES: no step takes
        // what a later step produces", asserting that from `Function.length`. Arity cannot carry
        // that claim: it reports how many parameters a function declares, not their TYPES, their
        // provenance, or what the body closes over. A calibrated probe made the point concretely
        // — a deliberately cyclic function taking (candidate, witness) also has arity 2, exactly
        // like step 1, while an arity-1 negative control was correctly rejected. The instrument
        // discriminates arity and nothing else, so as written it claimed discrimination it does
        // not have.
        //
        // WHERE ACYCLICITY IS ACTUALLY ESTABLISHED, so removing the false claim does not leave
        // the property unguarded: by TYPE PLACEMENT, and it is checked by the compiler rather
        // than here. `CooperativePluginWitness` appears in a RETURN type and never in a parameter
        // list (CP-040 §7.2 contract 2, §4.3's signatures) — that is what makes the ordering
        // readable from the types, and `ProducerEvidenceIndex` was DELETED rather than redefined
        // precisely because it was the parameter that encoded the circularity. The behavioural
        // half is the step-separation tests in this file: step 1 admits on structure alone, and
        // step 2 correlates without consulting a witness.
        //
        // WHAT IT IS STILL WORTH: a cheap shape guard. Adding a parameter to any step — the
        // mechanical way a later step's product gets threaded back into an earlier one — changes
        // these numbers and fails here, which sends the reader to the type-level contract above.
        assert.equal(admitStructuralCandidate.length, 2, "step 1: (message, part)")
        assert.equal(deriveAsyncTaskEpisodePairings.length, 3, "step 2: (messages, admitted, priorTasks)")
        assert.equal(classifyAsyncTaskReturnPart.length, 3, "step 3: (message, part, derivedPairings)")
    })

    it("the hash domain is the RAW admitted bytes, so an ICM body revision does not self-trigger drift", () => {
        const raw = bytes("completed.plain")
        const { outcome } = classifiedFixture()
        // Against the CAPTURE's own recorded hash, so this pins the domain to the raw admitted
        // bytes independently rather than restating whatever the helper currently hashes.
        assert.equal(outcome.witness.canonicalTextSha256, recordedSha("completed.plain"))
        // A managed ACTIVE REPRESENTATION of the same callback — what an extract-distill would
        // leave behind — must NOT be the hash domain. Hashing it would make every legitimate
        // ICM body edit look like external drift and disable the capability on first use.
        const managedRepresentation = raw.replace("Child answer body.", "[extract-distill output] gist")
        assert.notEqual(canonicalCallbackTextSha256(managedRepresentation), outcome.witness.canonicalTextSha256)
    })

    it("ONE MATCH, ONE REGION — every classified callback exposes exactly one addressable region", () => {
        for (const name of ["completed.plain", "error.E2_raw", "cancelled.plain", "error.E1_classified"]) {
            const cb = callbackMessage(bytes(name))
            const outcome = classifyOne([taskStartMessage(), cb], cb.info.id)
            assert.equal(outcome?.kind, "classified", name)
            if (outcome?.kind !== "classified") continue
            assert.equal(outcome.value.regionTag, bodyTagForState(outcome.value.state))
            assert.ok(outcome.value.bodyEnd >= outcome.value.bodyStart)
        }
    })

    it("the exposed offsets are re-derived from the CORRELATED TRUSTED id, not the candidate's claim", () => {
        // Step 2 already required the two to be equal, so this cannot fail on the real path.
        // The assertion pins that the trusted value is the one the offsets come from.
        const cb = callbackMessage(bytes("completed.plain"))
        const outcome = classifyOne([taskStartMessage({ callId: "toolu_A" }), cb], cb.info.id)
        assert.equal(outcome?.kind, "classified")
        if (outcome?.kind !== "classified") return
        const trustedPrefix = callbackEnvelopePrefix(outcome.value.childSessionId, outcome.value.state)
        assert.equal(outcome.value.bodyStart, trustedPrefix.length)
    })
})

// ================================================================================
// 7. The accepted residual — tested rather than denied.
// ================================================================================
describe("CP-040 4b — the accepted residual (DD-10B cooperative-plugin trust boundary)", () => {
    it("a cooperative-chain LOOKALIKE with one coincident real unmatched start CLASSIFIES", () => {
        // §10.3 requires the POSITIVE assertion. A suite that asserted the impossible would pass
        // until the day it mattered, and would then have taught the reader the opposite of the
        // truth. This design claims NO origin-proven or nonforgeable authority anywhere.
        const lookalike = callbackMessage(bytes("completed.plain"), { partId: "prt_someotherpluginwrote0001" })
        const outcome = classifyOne([taskStartMessage({ callId: "toolu_real" }), lookalike], lookalike.info.id)
        assert.equal(outcome?.kind, "classified")
        if (outcome?.kind !== "classified") return
        assert.equal(outcome.witness.trustBoundary, "cooperative-plugin")
        assert.equal(outcome.value.sourceTaskCallId, "toolu_real")
    })

    it("and the documented consequence: the GENUINE later callback then finds zero unmatched starts and fails closed", () => {
        const lookalike = callbackMessage(bytes("completed.plain"), { partId: "prt_someotherpluginwrote0002" })
        const genuine = callbackMessage(bytes("completed.plain"))
        const outcomes = classifyAsyncCallbacks([taskStartMessage({ callId: "toolu_real" }), lookalike, genuine])
        assert.equal(outcomes.get(lookalike.info.id)?.kind, "classified")
        const g = outcomes.get(genuine.info.id)
        assert.equal(g?.kind, "not-classified")
        // Consumption is one-to-one, so the failure mode is MISSED RELIEF for one genuine
        // callback — never mutation authority over two.
        assert.equal(g?.kind === "not-classified" ? g.reason : "", "unpaired-none")
    })
})

// ================================================================================
// 8. §4.8 accounting — DISCHARGING lane 4a's interim category.
//
// Driven through handleContextCommand, the production entry point, rather than an
// exported internal: "core used by production" is not "caller exercised" (check #18).
// ================================================================================
describe("CP-040 4b — §4.8 category: a classified callback's bytes are Tools, not User", () => {
    const BIG = "Z".repeat(40_000)
    const bigCallback = () =>
        callbackEnvelopePrefix(CHILD, "completed") + BIG + callbackEnvelopeSuffix("completed")

    const assistantWithUsage = (): any => ({
        info: {
            id: `msg_assistant${String(++partSeq).padStart(17, "0")}`,
            role: "assistant",
            sessionID: PARENT,
            time: { created: 1_756_000_200_000 },
            tokens: { input: 50_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [{ id: partId(), type: "text", text: "ack" }],
    })

    const render = async (messages: any[]): Promise<string> => {
        const captured: string[] = []
        const client = {
            session: {
                prompt: async (req: any) => {
                    captured.push(JSON.stringify(req))
                    return {}
                },
            },
        }
        // WIDENED FOR CP-040 lane B6. `/icm context` no longer classifies callbacks from the
        // message array alone — it builds the full async-region view, because a MANAGED region
        // must be counted at its active size rather than at the raw bytes session storage still
        // holds. That view replays the compression journal and consults the region stores, so a
        // literal carrying only what the old `analyzeTokens` read is no longer a `SessionState`
        // this command can run against.
        //
        // The fields are added HERE rather than defended in `composeCompressionJournal`, which
        // takes `compressJournal` undefended by design while defending `compressSummaries` with
        // `?? []` — that asymmetry is the shared machinery's own statement about which fields are
        // core. Loosening it for a test literal would tolerate malformed state everywhere, and
        // could mask real corruption, to spare one fixture four lines.
        const state: any = {
            stats: { totalManageTokens: 0 },
            manage: {
                toolIds: new Set<string>(),
                regionRevisions: {},
                regionEvidence: {},
            },
            compressJournal: [],
            overflowWithheldRegionKeys: new Set<string>(),
            compaction: undefined,
        }
        const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
        const { handleContextCommand } = await import("../lib/commands/context.js")
        await handleContextCommand({
            client,
            state,
            config: deepCloneConfig(defaultConfig),
            logger,
            sessionId: PARENT,
            messages,
        })
        assert.equal(captured.length, 1, "handleContextCommand must emit exactly one report")
        return JSON.parse(captured[0]!).body.parts.map((p: any) => p.text ?? "").join("\n")
    }

    const pct = (report: string, label: "User" | "Tools") => {
        const re = label === "User" ? /^User\s+([\d.]+)%/m : /^Tools \(\d+\)\s+([\d.]+)%/m
        const m = report.match(re)
        assert.ok(m, `could not read the ${label} line from the report`)
        return Number(m![1])
    }

    it("a CORRELATED callback lands in Tools; the SAME bytes UNCORRELATED fall back to User", async () => {
        // The two runs differ in exactly one thing: whether the notification-owning Task start
        // precedes the callback. That single difference is the classifier, so any movement
        // between the categories is attributable to it and to nothing else.
        const cb = callbackMessage(bigCallback())
        const withStart = await render([
            ordinaryUserMessage("kick it off"),
            taskStartMessage({ callId: "toolu_A" }),
            cb,
            assistantWithUsage(),
        ])
        const withoutStart = await render([ordinaryUserMessage("kick it off"), cb, assistantWithUsage()])

        // Correlated → Tools carries the mass, User does not.
        assert.ok(pct(withStart, "Tools") > 15, `expected Tools to carry the callback, got ${pct(withStart, "Tools")}%`)
        assert.ok(pct(withStart, "User") < 1, `expected User to be near-empty, got ${pct(withStart, "User")}%`)

        // Uncorrelated → fails closed to User. This is the POSITIVE CONTROL: without it, a
        // routing that silently dropped the bytes entirely would also show Tools≈0/User≈0 here
        // and the assertions above would still pass.
        assert.ok(
            pct(withoutStart, "User") > 15,
            `expected the uncorrelated callback under User, got ${pct(withoutStart, "User")}%`,
        )
        assert.ok(pct(withoutStart, "Tools") < 1)

        // And the mass is CONSERVED across the two categories rather than created or lost.
        const massWith = pct(withStart, "Tools") + pct(withStart, "User")
        const massWithout = pct(withoutStart, "Tools") + pct(withoutStart, "User")
        assert.ok(Math.abs(massWith - massWithout) < 1.0, `mass moved, not conserved: ${massWith} vs ${massWithout}`)
    })

    it("a DECLINED callback stays under User — the decline withholds body reach, not accounting", async () => {
        const declined = callbackMessage(
            declinedPriorOutputPrefix(CHILD, "cancelled") + BIG + "\n</task_prior_output>\n<task_error>\nx\n</task_error>\n</task>",
        )
        const report = await render([
            ordinaryUserMessage("kick it off"),
            taskStartMessage({ callId: "toolu_A" }),
            declined,
            assistantWithUsage(),
        ])
        assert.ok(pct(report, "User") > 15, "a declined callback is still visible and correctly accounted")
        assert.ok(pct(report, "Tools") < 1)
    })

    it("an ordinary human turn is untouched by the classifier", async () => {
        const report = await render([ordinaryUserMessage("H".repeat(40_000)), assistantWithUsage()])
        assert.ok(pct(report, "User") > 15)
        assert.ok(pct(report, "Tools") < 1)
    })
})

// ================================================================================
// 9. Population-level signal — the silent-inertness guard (§13.2, §12.2).
// ================================================================================
describe("CP-040 4b — population signal", () => {
    it("on a session containing known callbacks the classification rate is NON-ZERO", () => {
        // A uniformly not-classified population is the silent-inertness signature and nothing
        // else in the system reports it. This is the test that would have caught the
        // pre-Revision-8 templates, which required strings that exist nowhere in source.
        const messages: any[] = [ordinaryUserMessage("kick off three tasks")]
        const ids: string[] = []
        for (const name of ["completed.plain", "error.E2_raw", "cancelled.plain"]) {
            messages.push(taskStartMessage({ callId: `toolu_${name}` }))
            const cb = callbackMessage(bytes(name))
            ids.push(cb.info.id)
            messages.push(cb)
        }
        const outcomes = classifyAsyncCallbacks(messages)
        const classified = ids.filter((id) => outcomes.get(id)?.kind === "classified")
        assert.equal(classified.length, 3, "classification rate must be non-zero on a known-callback population")
    })
})
