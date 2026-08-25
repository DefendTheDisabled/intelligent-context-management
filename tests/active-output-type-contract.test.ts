import { describe, it } from "node:test"
import assert from "node:assert/strict"

import type { ActiveOutput, CanonicalToolPart, TargetAddress } from "../lib/state/types.js"

/**
 * §19 item 12's negative type fixture: the split legacy `ActiveOutput` discriminants are
 * enforced by the compiler, not merely by convention.
 *
 * Two things make this file work, and both are deliberate:
 *
 * 1. **Static `import type`, not a dynamic `any` import.** Most suites here load their
 *    subject through `await import(...)` into `let x: any`, which erases every type check
 *    in the file. A fixture written that way would compile no matter what the types said
 *    and would prove exactly nothing. (This is not hypothetical: it is why a stale
 *    `verifyRemappedState` arity call site passed `npm run typecheck` at exit 0 and only
 *    surfaced at runtime.)
 *
 * 2. **Paired positive controls.** `@ts-expect-error` succeeds if the next line raises
 *    *any* error, so a fixture that is invalid for an unrelated reason — a missing
 *    `canonicalPart`, a typo'd `kind` — passes while proving nothing about the property
 *    under test. Each negative below therefore has a positive twin that differs from it in
 *    **exactly one property**. The positives must compile; the negatives must not. Only
 *    that pairing localises the error to the discriminant.
 */

// Shared scaffolding, cast once so it can never be the source of an error below.
const address: TargetAddress = { callID: "call-1", parentMessageId: "msg-1", partId: "part-1" }
const canonicalPart = {} as CanonicalToolPart

// --- POSITIVE CONTROLS: these must COMPILE -----------------------------------

const questionWithInput: ActiveOutput = {
    kind: "legacy-opaque-question",
    address,
    form: "question",
    text: "rendered question replacement",
    questionInput: "scrubbed",
    canonicalPart,
}

const editWriteWithoutInput: ActiveOutput = {
    kind: "legacy-opaque-edit-write",
    address,
    form: "edit",
    text: "rendered edit replacement",
    canonicalPart,
}

// --- NEGATIVES: identical but for the one property under test ----------------

// A legacy question with no `questionInput` is unconstructable: §16 distinguishes the
// scrubbed and raw v3 renderings, and a value that cannot say which is not a question.
// @ts-expect-error questionInput is required on legacy-opaque-question
const questionMissingInput: ActiveOutput = {
    kind: "legacy-opaque-question",
    address,
    form: "question",
    text: "rendered question replacement",
    canonicalPart,
}

// Edit/write cannot carry `questionInput` at all — there is no question input to scrub,
// and admitting the field would re-open the merged legacy shape the split replaced.
//
// NOTE the directive sits on the PROPERTY, not on the declaration. The two negatives in
// this file fail in different places and each directive must sit where its own error
// lands: a MISSING required property is reported at the declaration line (above), while
// an EXCESS property is reported at the offending property line inside the literal. A
// directive placed by symmetry rather than by where the error surfaces reports as unused
// — which is itself a gate failure, so the misplacement cannot pass silently.
const editWriteWithInput: ActiveOutput = {
    kind: "legacy-opaque-edit-write",
    address,
    form: "edit",
    text: "rendered edit replacement",
    // @ts-expect-error questionInput does not exist on legacy-opaque-edit-write
    questionInput: "raw",
    canonicalPart,
}

describe("ActiveOutput legacy discriminant type contract (§19 item 12)", () => {
    it("keeps the positive controls constructable, so the negatives above are localised", () => {
        // If either of these ever stops compiling, the two @ts-expect-error lines start
        // passing for the wrong reason and this fixture silently stops testing anything.
        assert.equal(questionWithInput.kind, "legacy-opaque-question")
        assert.equal(questionWithInput.questionInput, "scrubbed")
        assert.equal(editWriteWithoutInput.kind, "legacy-opaque-edit-write")
        assert.equal("questionInput" in editWriteWithoutInput, false)
    })

    it("still produces the values the negative fixtures describe at runtime", () => {
        // The compiler rejects them; the runtime shapes remain what §16 would migrate, so
        // the fixture documents a type boundary rather than a value that cannot exist.
        assert.equal(questionMissingInput.kind, "legacy-opaque-question")
        assert.equal((editWriteWithInput as { questionInput?: string }).questionInput, "raw")
    })
})
