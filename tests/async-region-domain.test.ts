import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    asyncRegionKey,
    evidenceTargetAgrees,
    type AsyncRegionTarget,
    type AsyncRegionTargetEvidence,
    type CooperativePluginWitness,
} from "../lib/messages/async-task-return.js"

// ================================================================================
// CP-040 lane B1 - the sibling async-region domain.
//
// SCOPE OF THIS FILE: the class-local target, durable key, and integrity evidence
// (this section), and the resolver / materializer / operation matrix (below).
// Routing region refs into prune, extract-distill, the list, the grant and the
// queue is lane B2's - nothing here is wired to a consumer, and asserting that it
// were would certify a capability that does not exist yet.
// ================================================================================

const target = (
    parentMessageId: string,
    partId: string,
    region: AsyncRegionTarget["region"],
): AsyncRegionTarget => ({ kind: "async-task-return-region", parentMessageId, partId, region })

const witnessFor = (parentMessageId: string, partId: string): CooperativePluginWitness => ({
    parentSessionId: "ses_parent",
    parentMessageId,
    partId,
    childSessionId: "ses_child",
    sourceTaskCallId: "call_abc123",
    canonicalTextSha256: "0".repeat(64),
    pairing: "one-to-one",
    trustBoundary: "cooperative-plugin",
})

const evidenceFor = (
    t: AsyncRegionTarget,
    witness: CooperativePluginWitness = witnessFor(t.parentMessageId, t.partId),
): AsyncRegionTargetEvidence => ({ target: t, witness, sourceDescription: "run the audit" })

describe("CP-040 §3.4 — the class-local durable region key", () => {
    it("is deterministic, or no stored revision is ever readable back", () => {
        // POSITIVE CONTROL FIRST, because every injectivity assertion below is a `notEqual`,
        // and a constructor returning a fresh unique string per call would satisfy all of them
        // while indexing nothing. This is the assertion that fails if it did.
        assert.equal(
            asyncRegionKey(target("msg_a", "prt_a", "task_result")),
            asyncRegionKey(target("msg_a", "prt_a", "task_result")),
        )
    })

    it("separates every component, including the one uniqueness does not currently need", () => {
        const keys = [
            asyncRegionKey(target("msg_a", "prt_a", "task_result")),
            asyncRegionKey(target("msg_a", "prt_a", "task_error")), // same part, other region
            asyncRegionKey(target("msg_a", "prt_b", "task_result")), // same message, other part
            asyncRegionKey(target("msg_b", "prt_a", "task_result")), // other message, same part id
        ]
        assert.equal(new Set(keys).size, keys.length, "two distinct regions share one journal key")

        // The same instrument on a genuine duplicate, so the result above is discrimination
        // rather than a set that never collides because the values are unique by construction.
        assert.equal(new Set([...keys, keys[0]]).size, keys.length)
    })

    it("stays injective over colon-bearing host IDs — by escaping, not by a length prefix", () => {
        // THE SAME ADVERSARIAL PAIR THAT BROKE `regionGrantKey`, run through this key instead.
        // The premise that made a bare `:` join look safe - "host identifiers are colon-free" -
        // is false at its source: `generateID` validates a caller-supplied ID on
        // `startsWith(prefix)` ALONE and returns it unchanged, with no charset constraint
        // (`packages/core/src/id/id.ts:24-33`). Both IDs below pass host validation.
        //
        // This key needs no length prefix and must not acquire one: `stableCanonicalJson`
        // encodes each element with `JSON.stringify`, which QUOTES AND ESCAPES it, so the field
        // boundary cannot be moved by a field's own content. Two keys, two mechanisms - the
        // assertion pins the property rather than the mechanism.
        assert.notEqual(
            asyncRegionKey(target("msg_a", "prt_x:prt_y", "task_result")),
            asyncRegionKey(target("msg_a:prt_x", "prt_y", "task_result")),
            "two distinct regions share one journal key — revisions apply to the wrong body",
        )

        // A field whose text imitates the ENCODING itself, which is the shape that defeats a
        // hand-rolled join. A quote and a backslash are the two characters JSON escaping exists
        // for; if the encoder were `String()` or a template literal these would collapse.
        assert.notEqual(
            asyncRegionKey(target('msg_a","prt_b', "prt_c", "task_result")),
            asyncRegionKey(target("msg_a", 'prt_b","prt_c', "task_result")),
        )
        assert.notEqual(
            asyncRegionKey(target("msg_a\\", "prt_b", "task_result")),
            asyncRegionKey(target("msg_a", "\\prt_b", "task_result")),
        )
    })

    it("carries the class discriminant, so no other class can mint an equal key", () => {
        // The key opens with its own `kind`. A sibling class added later under §0.5's framework
        // gets its own discriminant for free rather than needing a namespace convention agreed
        // across files - which is the failure mode the promotion grant's three prefixes have to
        // manage by co-homing.
        assert.match(asyncRegionKey(target("msg_a", "prt_a", "task_result")), /^\["async-task-return-region"/)
    })
})

describe("CP-040 §3.5.1 — target identity versus correlation proof", () => {
    it("accepts evidence whose two field sets agree", () => {
        assert.equal(evidenceTargetAgrees(evidenceFor(target("msg_a", "prt_a", "task_result"))), true)
    })

    it("rejects divergence in either field, not just the first", () => {
        // The duplicate fields serve DIFFERENT schemas - target identity versus correlation
        // proof - and may never diverge. Checking only `parentMessageId` would pass a record
        // whose witness proves a different PART of the right message, which is precisely a
        // revision applied to the wrong body inside the right callback.
        const t = target("msg_a", "prt_a", "task_result")
        assert.equal(evidenceTargetAgrees(evidenceFor(t, witnessFor("msg_OTHER", "prt_a"))), false)
        assert.equal(evidenceTargetAgrees(evidenceFor(t, witnessFor("msg_a", "prt_OTHER"))), false)
    })
})
