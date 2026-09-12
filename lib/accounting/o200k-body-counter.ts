import { createRequire } from "node:module"
import { encode as encodeO200k } from "gpt-tokenizer/encoding/o200k_base"
import {
    createOrdinaryBodyCounter,
    OrdinaryBodyCounterInitializationError,
    type OrdinaryBodyCounter,
} from "./ordinary-body-counter.js"
import { qualifiedPackageAsset, qualifiedPackageProfile, qualifiedProfileDescriptor } from "./qualified-inventory.js"

/**
 * CP-ctx-058 A3 — the o200k ordinary body counter: a PURE LOW-LEVEL LITERAL-TEXT primitive over the
 * pinned `gpt-tokenizer@3.4.0` / `o200k_base` vocabulary.
 *
 * WHAT "LITERAL TEXT" MEANS HERE, AND WHY IT IS THE WHOLE POINT. Conversation bodies routinely
 * contain strings that LOOK like structural tokens — an agent quoting `<|endoftext|>`, a prompt
 * discussing `<|im_start|>`, a diff of tokenizer test data. Those are raw characters in a message
 * body, not frame markers, and an ordinary body count must treat them as the text they are:
 *
 *   - `encodeO200k(text)` with the library default THROWS on any such string (measured: `Error`).
 *   - `{ disallowedSpecial: new Set() }` and NO `allowedSpecial` encodes them as ordinary text
 *     (measured: `<|endoftext|>` → 7 tokens `[27,91,419,1440,919,91,29]`).
 *   - `{ allowedSpecial: … }` would collapse them to one structural id (measured: `[199999]`) —
 *     a 7× undercount of body text, and the mode this primitive must never use.
 *
 * WHY THE ERROR PROPAGATES (CP §5.4, EP-11). The incumbent overflow helper catches encode failures
 * and returns `Buffer.byteLength` under an `o200k` label — the mislabelling §5.4 forbids: "a count-time
 * byte substitute cannot retain an `o200k` label." There is no catch here. A failed management count
 * must propagate BEFORE the dependent operation stages or installs, so the operation is refused
 * rather than valued with a number from a different rule. That is a deliberate asymmetry with the
 * overflow path, which may degrade truthfully because the transport floor outranks exactness.
 *
 * SCOPE BOUNDARY — EP-C. This lands the ORDINARY profile only. `countO200k`'s blanket catch in
 * `token-utils.ts` sits on the OVERFLOW path and stays until L5 removes it together with §5.4's
 * path-specific policy; removing it here would let a literal-marker encode error escape into
 * transport, violating the floor this CP protects. So labelled-byte counting is NOT yet gone from
 * the process: `hooks.ts` still reaches that helper when it resolves the overflow counter.
 *
 * WHY A STATIC IMPORT, against the lazy-initialization grain (CP A1: "never eagerly initialize all
 * profiles"). Three measured reasons, in order of weight:
 *
 *   1. A SYNCHRONOUS PATH MUST EXIST. `resolveDescriptor` and `selectPreferred` are synchronous, and
 *      a consumer reaching an unprepared dependency with no `loadSync` degrades to LEGACY arithmetic
 *      under a modern descriptor — the silent failure the registry's bounded fallback exists to
 *      prevent. ESM offers no synchronous access to a dynamically imported namespace, so a dynamic
 *      import would make `loadSync` unimplementable.
 *   2. THE COST IS PRE-EXISTING, NOT ADDED. `token-utils.ts` already imports this exact module
 *      statically, and the transform path already imports `token-utils`. Measured on Node v24.12.0:
 *      cold import 77.78 ms / 31.38 MiB heap; a second import of the already-resident module 1.09 ms.
 *      ES modules are singletons, so this import shares that instance rather than adding one.
 *   3. A `createRequire` CJS fallback would load a SECOND 31 MiB copy of the vocabulary.
 *
 * The honest consequence, recorded rather than glossed: o200k "preparation" is nominal — the
 * vocabulary is resident from module import, not from the preparation call. The lifecycle still runs
 * (so admission, failure isolation and the readiness observable behave uniformly across dependencies),
 * but nothing about this profile is deferred. If L5/L6 ever removes `token-utils.ts`'s static import,
 * the 77.78 ms / 31.38 MiB becomes attributable to THIS module.
 */

const PROFILE_ID = "o200kBaseLiteral"

const PROFILE = qualifiedPackageProfile(PROFILE_ID)
const ASSET = qualifiedPackageAsset(PROFILE.assetId)

export const O200K_BODY_COUNTER_DESCRIPTOR = qualifiedProfileDescriptor(PROFILE_ID)

/** The pinned dependency this profile counts through, for diagnostics and the packaging gate. */
export const O200K_BODY_COUNTER_DEPENDENCY = Object.freeze({
    packageName: ASSET.packageName,
    packageVersion: ASSET.packageVersion,
    entry: ASSET.entry,
    vocabularyFile: ASSET.file,
    vocabularyBytes: ASSET.bytes,
    vocabularySha256: ASSET.sha256,
})

/**
 * Encode as literal raw text and return the token count.
 *
 * No `try`/`catch`: see the error-propagation note above. `encodeO200k` is called with an EMPTY
 * `disallowedSpecial` set and no `allowedSpecial`, which is the only combination that treats
 * token-looking strings as the body text they are.
 */
function countO200kLiteral(text: string): number {
    if (text.length === 0) return 0
    return encodeO200k(text, { disallowedSpecial: new Set() }).length
}

/**
 * The literal-text count, exposed for conformance evidence and for the overflow primitive L5 will
 * unify with this one. Deliberately separate from the facade so a test can drive the rule itself
 * without going through descriptor resolution.
 */
export function countO200kBodyLiteral(text: string): number {
    return countO200kLiteral(text)
}

/**
 * The resolved dependency's own declared version.
 *
 * WHAT THIS CHECK IS FOR, and what it is not. npm verifies the tarball against the recorded
 * `integrity` at INSTALL time — a stronger guarantee over the package's bytes than this plugin can
 * re-derive, and what the exact `packageVersion` pin actually buys. This covers the case npm's check
 * cannot: a consumer's tree holding a DIFFERENT version than the inventory qualified. A different
 * version is a different counting rule, so it is an initialization failure rather than a silently
 * different number — the registry records it per dependency and serves a truthful declared fallback.
 *
 * Unresolvable is a failure too, not a pass. An earlier draft returned `null` here and skipped the
 * comparison, which made the check unfalsifiable on any runtime where resolution failed.
 */
function resolvedPackageVersion(): string {
    const manifestSpecifier = `${ASSET.packageName}/package.json`
    let manifest: { version?: unknown }
    try {
        manifest = createRequire(import.meta.url)(manifestSpecifier) as { version?: unknown }
    } catch (cause) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-read",
            PROFILE_ID,
            `Cannot resolve ${manifestSpecifier}; reinstall ICM's dependencies`,
            cause,
        )
    }
    if (typeof manifest.version !== "string" || manifest.version.length === 0) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-invalid",
            PROFILE_ID,
            `${manifestSpecifier} declares no version`,
        )
    }
    return manifest.version
}

function buildCounter(): OrdinaryBodyCounter {
    const resolved = resolvedPackageVersion()
    if (resolved !== ASSET.packageVersion) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-invalid",
            PROFILE_ID,
            `Qualified ${ASSET.packageName} version ${ASSET.packageVersion} does not match the resolved ${resolved}`,
        )
    }
    return createOrdinaryBodyCounter(O200K_BODY_COUNTER_DESCRIPTOR, countO200kLiteral)
}

/**
 * A3's async preparation path. Nothing loads here — the vocabulary is resident from this module's
 * own static import — so this resolves immediately and exists so the dependency participates in the
 * same registration/preparation/admission lifecycle every other profile does.
 */
export function loadO200kBodyCounter(): Promise<OrdinaryBodyCounter> {
    return Promise.resolve(buildCounter())
}

/** The synchronous path, which is the SAME import path — see reason 1 above. */
export function loadO200kBodyCounterSync(): OrdinaryBodyCounter {
    return buildCounter()
}
