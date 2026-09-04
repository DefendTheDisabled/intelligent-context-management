/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 2 — the test-only Fixture Authority Split (Addendum §6.5).
 *
 * `seedCurrentOutputRepresentation` is the only helper ordinary behavior tests use to
 * establish a CURRENT (pre-cutover) managed-output form on a live `SessionState`. Before a
 * future Lane 6 authority cutover, its implementation writes the currently authoritative flat
 * fields (`state.manage.toolIds`, `state.extractDistillReplacements`) so every test that calls
 * it stays behavior-identical; nothing about that runtime behavior changes in this lane. At
 * Lane 6, in the same commit as the production cutover, its implementation changes to emit
 * validated journal streams only, and the flat-current branch is deleted (Addendum §6.5 item 1).
 *
 * `makePreCutoverOutputSidecar` is the only helper allowed to spell non-empty legacy
 * `manage.toolIds` / `prune.toolIds`, `origins`, or a top-level `extractDistillReplacements`
 * object as SERIALIZED bytes (plain JSON-shaped values, never a live `SessionState`). It is
 * used by schema-rename, old-reader, migration, and fork tests that construct a raw
 * pre-cutover payload rather than a live session (Addendum §6.5 item 2).
 *
 * Neither helper is imported by any production module (`lib/**`) — both are test-only, and a
 * static scan (Addendum U-T22) is expected to confirm that no other test file spells a
 * non-empty legacy value outside these two entrances. Pure expected bytes for a differential
 * old-vs-new comparison stay external to both helpers (Addendum §6.5 item 3) — callers pass
 * the fixture values explicitly rather than reading them back out of this module.
 */
import type { ManageOrigin, SessionState } from "../lib/state/types.js"

// ----------------------------------------------------------------
// seedCurrentOutputRepresentation — live SessionState, current (pre-cutover) authority
// ----------------------------------------------------------------

export interface CurrentOutputSeed {
    callId: string
    /** Provide only for an extract-distill replacement; omit for an ordinary managed/pruned stub. */
    replacement?: string
    /**
     * Defaults to `true`. Real extract-distill/prune always marks `callId` managed via
     * `manage.toolIds` (state-persistence.test.ts's "same-snapshot atomicity" pairing), so
     * this should stay `true` for nearly every seed. Set `false` only to reproduce a narrow
     * fixture that seeds `extractDistillReplacements` WITHOUT also marking the call managed —
     * i.e. `replacement` is required whenever `managed` is `false`, since an unmanaged,
     * non-replaced seed would do nothing.
     */
    managed?: boolean
    /** Provide to also seed `state.manage.origins.set(callId, origin)` — the same-call
     *  provenance record a real prune/extract-distill/sweep decision would have left
     *  alongside the `toolIds`/`extractDistillReplacements` mark above. Omit when a test does
     *  not exercise origin-dependent behavior. */
    origin?: ManageOrigin
}

/**
 * Marks one or more call IDs as already managed on a live `SessionState`, exactly as an
 * earlier prune (bare `callId`) or extract-distill (`callId` + `replacement`) decision would
 * have left it — optionally including the same-call `manage.origins` provenance record.
 * Accepts a single seed or an array so both single-call and bulk/loop call sites convert
 * uniformly. Each of the three underlying mutations (`toolIds.add`, `extractDistillReplacements
 * .set`, `origins.set`) is independent and idempotent per call ID, so their relative order
 * within one seed does not matter.
 */
export function seedCurrentOutputRepresentation(
    state: SessionState,
    seeds: CurrentOutputSeed | readonly CurrentOutputSeed[],
): void {
    const list = Array.isArray(seeds) ? seeds : [seeds]
    for (const seed of list) {
        if (seed.managed ?? true) state.manage.toolIds.add(seed.callId)
        if (seed.replacement !== undefined) {
            state.extractDistillReplacements.set(seed.callId, seed.replacement)
        }
        if (seed.origin !== undefined) {
            state.manage.origins.set(seed.callId, seed.origin)
        }
    }
}

// ----------------------------------------------------------------
// makePreCutoverOutputSidecar — serialized (non-live) legacy payload fragments
// ----------------------------------------------------------------

export interface PreCutoverOutputSidecarFixture {
    toolIds?: string[]
    messageIds?: string[]
    origins?: Record<string, { source: string; originMessageId: string }>
    extractDistillReplacements?: Record<string, string>
    /**
     * Outer container key for the toolIds/messageIds/origins fragment. Defaults to `"manage"`;
     * pass `"prune"` to build a pre-rename (v3-era) legacy-keyed fixture (DD-4's
     * `normalizeLegacyPersisted` shim tests).
     */
    containerKey?: "manage" | "prune"
}

export interface PreCutoverOutputSidecarFragment {
    toolIds: string[]
    messageIds?: string[]
    origins?: Record<string, { source: string; originMessageId: string }>
}

export interface PreCutoverOutputSidecar {
    manage?: PreCutoverOutputSidecarFragment
    prune?: PreCutoverOutputSidecarFragment
    extractDistillReplacements?: Record<string, string>
}

/**
 * Builds a serialized (JSON-shaped, never live) fragment carrying non-empty legacy
 * `toolIds`/`messageIds`/`origins` under `containerKey` (default `"manage"`, or `"prune"` for
 * a pre-rename fixture), plus an optional top-level `extractDistillReplacements`. Callers
 * splice the result into a larger raw fixture object with
 * `{ ...bigFixture, ...makePreCutoverOutputSidecar({...}) }`, or read `.manage`/`.prune`
 * directly when only the inner fragment (e.g. for a property assignment) is needed. Never
 * mutates a live `SessionState` — every field here is a plain array/object, matching the
 * on-disk `PersistedManage` shape, not `Manage`'s live `Set`/`Map`. Requires the caller to
 * omit any new-authority marker (there is no parameter for one): this fixture can only ever
 * describe a pre-cutover payload, by construction.
 */
export function makePreCutoverOutputSidecar(fixture: PreCutoverOutputSidecarFixture): PreCutoverOutputSidecar {
    const fragment: PreCutoverOutputSidecarFragment = { toolIds: fixture.toolIds ?? [] }
    if (fixture.messageIds !== undefined) fragment.messageIds = fixture.messageIds
    if (fixture.origins !== undefined) fragment.origins = fixture.origins

    const result: PreCutoverOutputSidecar = {}
    result[fixture.containerKey ?? "manage"] = fragment
    if (fixture.extractDistillReplacements !== undefined) {
        result.extractDistillReplacements = fixture.extractDistillReplacements
    }
    return result
}
