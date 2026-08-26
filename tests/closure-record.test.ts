/**
 * CP-040 DD-7 — the structural replication of OpenCode's complete-branch-closure classifier.
 *
 * THIS FILE IS THE MAINTENANCE COUPLING'S ALARM. `lib/messages/closure-record.ts` mirrors
 * `packages/core/src/session/closure-record.ts` at OpenCode `d8c23abcb` by copying rather than
 * importing (the `acf.` key is a fork-only feature and ICM must stay a pure plugin). A copy drifts
 * SILENTLY when the original changes, so the expected values below are written as LITERALS taken
 * from the host source — never derived by calling ICM's own helpers, which would only prove the
 * implementation agrees with itself.
 *
 * THE PROPERTY UNDER TEST IS STRICTNESS IN BOTH DIRECTIONS. The host's gate is strict by
 * documented intent — "a partial or malformed lookalike remains ordinary synthetic transcript
 * data" — and the error directions are asymmetric: excluding too much is the DD-7 dormancy bug,
 * excluding too little is the defect this repairs. So every rejection below is paired with a
 * POSITIVE CONTROL through the same instrument: the same fixture with that one defect repaired
 * must flip to `true`. Without the pairing a rejection proves only that something said no.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    CLOSURE_RECORD_METADATA_KEY,
    isCompleteClosurePair,
} from "../lib/messages/closure-record.js"

const SES = "ses_closure_host"
const MID = "msg_closure_1"
const PID = "prt_closure_1"
const CHILD = "ses_closure_child"

// --- canonical texts, transcribed from the host's `closureSentence` composition ---------------
// All four terminal branches plus the `yielded` prefix are represented, so a drift in any one
// sentence fails here rather than in production.
const SELF_COMPLETED =
    "[Branch closure] This Session's prior Task execution: The tracked execution completed before cancellation took effect."
const SELF_CANCELLED_YIELDED =
    "[Branch closure] This Session's prior Task execution: The Task had yielded with attached work outstanding at the fence. Cancellation won physical closure."
const EDGE_ERROR = `[Branch closure] Child Session ${CHILD}: The tracked execution ended with an error before cancellation took effect. Owner Session: ${SES}.`
const ROOT_BARE = `[Branch closure] Requested Session ${SES}: Its in-scope Task branch reached conversational quiescence.`
const ROOT_UNKNOWN = `[Branch closure] Requested Session ${SES}: The terminal outcome could not be established. Its in-scope Task branch reached conversational quiescence.`

const selfData = (): any => ({
    version: 1,
    freeze_owner_operation_id: "op_freeze_1",
    generation: 1,
    fact_key: "fk_1",
    identity_source: "session_identity",
    record_kind: "self",
    subject_session_id: SES,
    terminal_outcome: "completed",
})

const edgeData = (): any => ({
    version: 1,
    freeze_owner_operation_id: "op_freeze_1",
    generation: 2,
    fact_key: "fk_1",
    identity_source: "session_identity",
    record_kind: "edge",
    subject_session_id: CHILD,
    owner_session_id: SES,
    child_session_id: CHILD,
    terminal_outcome: "error",
})

const rootData = (): any => ({
    version: 1,
    freeze_owner_operation_id: "op_freeze_1",
    generation: 1,
    fact_key: "fk_1",
    identity_source: "session_identity",
    record_kind: "root",
    subject_session_id: SES,
    requested_root_session_id: SES,
    branch_outcome: "quiesced",
})

/** A complete closure pair. `data` and `text` are supplied together so each stays mutable alone. */
function record(data: any, text: string, partOverrides: any = {}, infoOverrides: any = {}): any {
    return {
        info: { id: MID, sessionID: SES, role: "user", time: { created: 100 }, ...infoOverrides },
        parts: [
            {
                id: PID,
                sessionID: SES,
                messageID: MID,
                type: "text",
                synthetic: true,
                text,
                metadata: { [CLOSURE_RECORD_METADATA_KEY]: data },
                ...partOverrides,
            },
        ],
    }
}

describe("CP-040 DD-7 — isCompleteClosurePair (host replication)", () => {
    describe("ADMITS every complete pair the host writes", () => {
        it("self, edge and root — and all four terminal sentences", () => {
            assert.equal(isCompleteClosurePair(record(selfData(), SELF_COMPLETED)), true, "self")
            assert.equal(isCompleteClosurePair(record(edgeData(), EDGE_ERROR)), true, "edge")
            assert.equal(isCompleteClosurePair(record(rootData(), ROOT_BARE)), true, "root")

            const yielded = { ...selfData(), terminal_outcome: "cancelled", state_at_fence: "yielded_with_outstanding_work" }
            assert.equal(
                isCompleteClosurePair(record(yielded, SELF_CANCELLED_YIELDED)),
                true,
                "cancelled + yielded prefix",
            )
            const unknown = { ...rootData(), terminal_outcome: "unknown" }
            assert.equal(isCompleteClosurePair(record(unknown, ROOT_UNKNOWN)), true, "unknown")
        })
    })

    describe("the STRICT gate — a malformed lookalike is ordinary transcript data", () => {
        it("DISCRIMINATING: one synthetic part carrying the key is NOT sufficient", () => {
            // This is the test that fails if the replication is ever "simplified" to the weaker
            // shape the host deliberately confines to identity sourcing
            // (`closure/identity.ts:52-62`). The fixture satisfies every structural condition and
            // carries the reserved key; only the PAYLOAD is malformed.
            const malformed = { ...selfData(), version: 2 }
            const lookalike = record(malformed, SELF_COMPLETED)
            assert.equal(lookalike.parts.length, 1, "fixture guard: exactly one part")
            assert.equal(lookalike.parts[0].synthetic, true, "fixture guard: synthetic")
            assert.ok(
                CLOSURE_RECORD_METADATA_KEY in lookalike.parts[0].metadata,
                "fixture guard: it carries the reserved key",
            )
            assert.equal(isCompleteClosurePair(lookalike), false, "and is STILL not a closure pair")

            // POSITIVE CONTROL: repair the one defect and the same fixture flips.
            assert.equal(isCompleteClosurePair(record(selfData(), SELF_COMPLETED)), true)
        })

        it("rejects an exact-text mismatch of a single character", () => {
            const almost = SELF_COMPLETED.replace("prior Task", "prior task")
            assert.notEqual(almost, SELF_COMPLETED, "fixture guard: the text really differs")
            assert.equal(isCompleteClosurePair(record(selfData(), almost)), false)
            assert.equal(isCompleteClosurePair(record(selfData(), SELF_COMPLETED)), true, "control")
        })
    })

    describe("structural conditions, each isolated by its own positive control", () => {
        it("role, part count, part type, synthetic flag, and both part↔message identity links", () => {
            const ok = () => isCompleteClosurePair(record(selfData(), SELF_COMPLETED))
            assert.equal(ok(), true, "baseline control")

            assert.equal(
                isCompleteClosurePair(record(selfData(), SELF_COMPLETED, {}, { role: "assistant" })),
                false,
                "role",
            )

            const twoParts = record(selfData(), SELF_COMPLETED)
            twoParts.parts.push({ type: "text", text: "extra", sessionID: SES, messageID: MID })
            assert.equal(isCompleteClosurePair(twoParts), false, "part count")

            assert.equal(
                isCompleteClosurePair(record(selfData(), SELF_COMPLETED, { type: "file" })),
                false,
                "part type",
            )
            assert.equal(
                isCompleteClosurePair(record(selfData(), SELF_COMPLETED, { synthetic: undefined })),
                false,
                "synthetic absent",
            )
            assert.equal(
                isCompleteClosurePair(record(selfData(), SELF_COMPLETED, { synthetic: false })),
                false,
                "synthetic false",
            )
            assert.equal(
                isCompleteClosurePair(record(selfData(), SELF_COMPLETED, { sessionID: "ses_other" })),
                false,
                "part.sessionID link",
            )
            assert.equal(
                isCompleteClosurePair(record(selfData(), SELF_COMPLETED, { messageID: "msg_other" })),
                false,
                "part.messageID link",
            )
        })
    })

    describe("metadata gate — and the UPSTREAM INERTNESS property", () => {
        it("an ordinary message with no metadata is not a closure pair (inert upstream)", () => {
            // The load-bearing publication property: upstream OpenCode never sets `acf.*`, so this
            // predicate answers `false` for every upstream message and ICM's behaviour there is
            // exactly what it was before the replication landed.
            const noMeta = record(selfData(), SELF_COMPLETED, { metadata: undefined })
            assert.equal(isCompleteClosurePair(noMeta), false)
            const plainMeta = record(selfData(), SELF_COMPLETED, { metadata: { other: 1 } })
            assert.equal(isCompleteClosurePair(plainMeta), false, "unrelated metadata")
        })

        it("the reserved key must be the ONLY key on the part metadata", () => {
            const extra = record(selfData(), SELF_COMPLETED, {
                metadata: { [CLOSURE_RECORD_METADATA_KEY]: selfData(), sibling: true },
            })
            assert.equal(isCompleteClosurePair(extra), false)
            assert.equal(isCompleteClosurePair(record(selfData(), SELF_COMPLETED)), true, "control")
        })

        it("the reserved value must itself be an object", () => {
            const scalar = record(selfData(), SELF_COMPLETED, {
                metadata: { [CLOSURE_RECORD_METADATA_KEY]: "closed" },
            })
            assert.equal(isCompleteClosurePair(scalar), false)
        })
    })

    describe("payload validation, each isolated by its own positive control", () => {
        it("identity_source must be one of the three admitted values", () => {
            for (const source of ["session_identity", "resume_admission"]) {
                assert.equal(
                    isCompleteClosurePair(record({ ...selfData(), identity_source: source }, SELF_COMPLETED)),
                    true,
                    source,
                )
            }
            assert.equal(
                isCompleteClosurePair(record({ ...selfData(), identity_source: "invented" }, SELF_COMPLETED)),
                false,
                "rejects an unlisted source",
            )
        })

        it("prior_user_message additionally requires a non-empty source_user_message_id", () => {
            const missing = { ...selfData(), identity_source: "prior_user_message" }
            assert.equal(isCompleteClosurePair(record(missing, SELF_COMPLETED)), false)
            // POSITIVE CONTROL: supplying the conditional key flips the same fixture.
            const supplied = { ...missing, source_user_message_id: "msg_prior_1" }
            assert.equal(isCompleteClosurePair(record(supplied, SELF_COMPLETED)), true)
        })

        it("version, generation, and the non-empty string fields", () => {
            const bad = (patch: any) => isCompleteClosurePair(record({ ...selfData(), ...patch }, SELF_COMPLETED))
            assert.equal(bad({ version: 2 }), false, "version")
            assert.equal(bad({ generation: 0 }), false, "generation must be positive")
            assert.equal(bad({ generation: 1.5 }), false, "generation must be an integer")
            assert.equal(bad({ generation: "1" }), false, "generation must be a number")
            assert.equal(bad({ fact_key: "" }), false, "fact_key")
            assert.equal(bad({ freeze_owner_operation_id: "" }), false, "freeze_owner_operation_id")
            assert.equal(bad({ subject_session_id: "" }), false, "subject_session_id")
            assert.equal(bad({}), true, "POSITIVE CONTROL: the unpatched payload passes")
        })

        it("an unknown key anywhere in the payload rejects it", () => {
            assert.equal(
                isCompleteClosurePair(record({ ...selfData(), extra_field: "x" }, SELF_COMPLETED)),
                false,
            )
        })

        it("state_at_fence, when present, must carry the one admitted value", () => {
            const wrong = { ...selfData(), state_at_fence: "something_else" }
            assert.equal(isCompleteClosurePair(record(wrong, SELF_COMPLETED)), false)
            const right = {
                ...selfData(),
                terminal_outcome: "cancelled",
                state_at_fence: "yielded_with_outstanding_work",
            }
            assert.equal(isCompleteClosurePair(record(right, SELF_CANCELLED_YIELDED)), true, "control")
        })
    })

    describe("record_kind branches and their cross-field identity checks", () => {
        it("an unrecognised record_kind is rejected", () => {
            assert.equal(
                isCompleteClosurePair(record({ ...selfData(), record_kind: "branch" }, SELF_COMPLETED)),
                false,
            )
        })

        it("self: subject_session_id must be this session", () => {
            const foreign = { ...selfData(), subject_session_id: "ses_elsewhere" }
            assert.equal(isCompleteClosurePair(record(foreign, SELF_COMPLETED)), false)
            assert.equal(isCompleteClosurePair(record(selfData(), SELF_COMPLETED)), true, "control")
        })

        it("edge: owner must be this session and subject must equal the child", () => {
            assert.equal(
                isCompleteClosurePair(record({ ...edgeData(), owner_session_id: "ses_other" }, EDGE_ERROR)),
                false,
                "owner",
            )
            assert.equal(
                isCompleteClosurePair(record({ ...edgeData(), subject_session_id: SES }, EDGE_ERROR)),
                false,
                "subject must equal child",
            )
            assert.equal(isCompleteClosurePair(record(edgeData(), EDGE_ERROR)), true, "control")
        })

        it("root: branch_outcome must be quiesced, and a yielded root must name its outcome", () => {
            assert.equal(
                isCompleteClosurePair(record({ ...rootData(), branch_outcome: "drained" }, ROOT_BARE)),
                false,
                "branch_outcome",
            )
            const yieldedNoOutcome = {
                ...rootData(),
                state_at_fence: "yielded_with_outstanding_work",
            }
            assert.equal(isCompleteClosurePair(record(yieldedNoOutcome, ROOT_BARE)), false, "yielded")
            assert.equal(isCompleteClosurePair(record(rootData(), ROOT_BARE)), true, "control")
        })
    })

    describe("the ordinary classes ICM must keep seeing", () => {
        it("an async task callback, an authored prompt, and an empty message are all false", () => {
            const callback = {
                info: { id: "msg_cb", sessionID: SES, role: "user", time: { created: 100 } },
                parts: [
                    {
                        id: "prt_cb",
                        sessionID: SES,
                        messageID: "msg_cb",
                        type: "text",
                        synthetic: true,
                        text: "<task_result>child finished</task_result>",
                    },
                ],
            }
            assert.equal(isCompleteClosurePair(callback as any), false, "task callback")

            const authored = {
                info: { id: "msg_u", sessionID: SES, role: "user", time: { created: 100 } },
                parts: [{ id: "prt_u", sessionID: SES, messageID: "msg_u", type: "text", text: "hi" }],
            }
            assert.equal(isCompleteClosurePair(authored as any), false, "authored prompt")

            const empty = {
                info: { id: "msg_e", sessionID: SES, role: "user", time: { created: 100 } },
                parts: [],
            }
            assert.equal(isCompleteClosurePair(empty as any), false, "empty")
        })
    })
})
