/**
 * Use-evidence scope helpers.
 *
 * ⚠ WHAT THIS FILE USED TO BE. CP-ctx-058 A4 / EP-12 built a one-shot USER-FACING notice here —
 * "Token counts for <model> are approximate" — delivered to the owning root session the first time
 * an unqualified, unavailable or class-proxy basis actually counted. The user ruled that channel
 * out on 2026-09-18: it "provides no information upon which an agent or a user may act — it is by
 * its nature not supporting either user or agent." The ledger, the owner-ancestry walk, the
 * destination-parameter derivation, the root-thread and toast channels, and the three status
 * sentences are all gone with it. The disclosure that remains is the DEBUG LOG's
 * `ordinaryBodyProfileId` on `Context usage updated`, plus the registry's own selection and
 * preparation-failure warn lines — an operator surface, which is where this belongs.
 *
 * WHAT SURVIVES, AND WHY IT IS STILL HERE. The two helpers below are the write/read pair for the
 * per-session use-evidence sets (`countedProfileIds`, `countedProjectionBasisIds`). They have no
 * reader now that the notice's gate is gone, so they are consumer-less by the CP's own standard;
 * they are retired in the immediately following landing rather than in the channel cut, so that
 * the cut stands alone and can ship without the retirement.
 */

/** Record that `profileId` did arithmetic within `scope`'s session. */
export function markCounterUsed(scope: Set<string>, profileId: string): void {
    scope.add(profileId)
}

export function hasCounterBeenUsed(scope: Set<string> | undefined, profileId: string): boolean {
    return scope?.has(profileId) ?? false
}
