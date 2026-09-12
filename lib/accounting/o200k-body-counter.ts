import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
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
 * profiles"). It stands on ONE reason, and the audit removed the other two:
 *
 *   THE COST IS PRE-EXISTING, NOT ADDED. `54a33bc:token-utils.ts:15` already imports this exact
 *   module statically and the transform path already imports `token-utils`, so only ONE
 *   encoding-module load is observed either way (~31.35 MiB). ES modules are singletons; this import
 *   shares that instance rather than adding one. If L5/L6 ever removes `token-utils.ts`'s static
 *   import, that cost becomes attributable to THIS module.
 *
 * ⚠ THE NECESSITY ARGUMENT THAT WAS HERE IS FALSE, and it is corrected rather than deleted because
 * it is the kind of claim that gets re-derived. It said a missing `loadSync` would "degrade to LEGACY
 * arithmetic under a modern descriptor". It would not. Without a synchronous path, fresh selection
 * returns `engine-not-prepared` and serves a TRUTHFUL declared fallback, and retained resolution
 * REFUSES — `resolveDescriptor` returns null, the epoch is cleared, and the observation surface
 * reports `epochUnresolvable` → `unavailable`, explicitly not a silent legacy number. So `loadSync`
 * is a convenience that keeps a missed ingress counting correctly; it is not what prevents
 * mislabelling. A `createRequire` CJS fallback loading a second copy was the third reason and is
 * moot once the first is withdrawn.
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
 * `integrity` AT INSTALL TIME, which is what the exact `packageVersion` pin buys. Note the precise
 * scope, because overreading it is what left the vocabulary unverified in L3: that check covers the
 * bytes npm WROTE, at the moment it wrote them. It says nothing about the tree afterwards, and a
 * post-install edit to a file in `node_modules` is exactly the case the audit demonstrated. Hence
 * `verifyVocabularyIntegrity` below — install-time attestation and runtime identity are different
 * claims, and the counting rule needs the second.
 *
 * This check covers its own case: a consumer's tree holding a DIFFERENT version than the inventory
 * qualified. A different version is a different counting rule, so it is an initialization failure
 * rather than a silently different number — the registry records it per dependency and serves a
 * truthful declared fallback.
 *
 * Unresolvable is a failure too, not a pass. An earlier draft returned `null` here and skipped the
 * comparison, which made the check unfalsifiable on any runtime where resolution failed.
 */
export interface O200kBodyCounterLoadOptions {
    /**
     * The installed dependency's root directory. Defaults to the resolved `gpt-tokenizer` package.
     *
     * The same seam `WasmAssetLoadOptions.assetDirectory` provides, and for the same reason: the
     * gates below are only meaningful if a test can drive them against a tree it may legitimately
     * corrupt. Without it the acceptance cases would have to mutate this process's real
     * `node_modules`, which would corrupt the run rather than test it.
     */
    readonly dependencyRoot?: string
}

function resolveDependencyRoot(options: O200kBodyCounterLoadOptions): string {
    if (options.dependencyRoot !== undefined) return options.dependencyRoot
    const manifestSpecifier = `${ASSET.packageName}/package.json`
    try {
        return dirname(createRequire(import.meta.url).resolve(manifestSpecifier))
    } catch (cause) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-read",
            PROFILE_ID,
            `Cannot resolve ${manifestSpecifier}; reinstall ICM's dependencies`,
            cause,
        )
    }
}

function resolvedPackageVersion(dependencyRoot: string): string {
    const manifestPath = join(dependencyRoot, "package.json")
    let manifest: { version?: unknown }
    try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown }
    } catch (cause) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-read",
            PROFILE_ID,
            `Cannot read ${manifestPath}; reinstall ICM's dependencies`,
            cause,
        )
    }
    if (typeof manifest.version !== "string" || manifest.version.length === 0) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-invalid",
            PROFILE_ID,
            `${manifestPath} declares no version`,
        )
    }
    return manifest.version
}

/**
 * Verify the VOCABULARY MODULE's actual bytes before this dependency is admitted.
 *
 * ⚠ WHY THIS EXISTS, stated as the correction it is. L3 shipped without it on my argument that the
 * 57 reference plans establish the vocabulary FUNCTIONALLY, so a digest check "would buy nothing".
 * The audit falsified that experimentally: changing ONE rank byte (`180020`, `" hardcover"` →
 * `" hardcovez"`) changed the original text's count from 1 to 2 while **all 57 plans still passed**,
 * the build succeeded, preparation succeeded with no synchronous fallback, and the epoch kept the
 * original `assetId`. A vocabulary has ~200,000 ranks and a plan corpus touches a few hundred
 * tokens; the plans sample the rule, they do not pin it. Version equality does not pin it either —
 * the bytes under a correct version number are exactly what changed.
 *
 * So identity is established by DIGEST, at both gates: here before admission, and in
 * `scripts/copy-runtime-assets.mjs` at build. A mismatch is a DEPENDENCY failure — the registry
 * records it per dependency and serves a truthful declared fallback, leaving the Claude facades
 * untouched — never a silently different count under a descriptor that claims this rule.
 *
 * Cost: one read + SHA-256 of 2,223,080 bytes, measured at a 1.49 ms median over seven warm samples,
 * paid once per process at preparation. This is also what makes o200k preparation REAL work rather
 * than the nominal step L3 described.
 */
function verifyDependencyIntegrity(dependencyRoot: string): void {
    // EVERY PINNED FILE, not the vocabulary alone. The vocabulary holds the ranks, but the entry
    // module names WHICH ranks module is loaded and the encoding params carry the split regex and the
    // special-token map — each determines the counting rule, and a changed entry could point at a
    // different vocabulary entirely while the pinned one still matched. The small pins total ~29 KB;
    // the vocabulary dominates the measured 1.49 ms.
    for (const pin of [
        ...ASSET.pinnedFiles,
        { file: ASSET.file, bytes: ASSET.bytes, sha256: ASSET.sha256 },
    ]) {
        const path = join(dependencyRoot, pin.file)
        let bytes: Buffer
        try {
            bytes = readFileSync(path)
        } catch (cause) {
            throw new OrdinaryBodyCounterInitializationError(
                "asset-read",
                PROFILE_ID,
                `Cannot read ${ASSET.packageName} file ${pin.file} at ${path}`,
                cause,
            )
        }
        const digest = createHash("sha256").update(bytes).digest("hex")
        if (bytes.byteLength !== pin.bytes || digest !== pin.sha256) {
            throw new OrdinaryBodyCounterInitializationError(
                "asset-integrity",
                PROFILE_ID,
                `${ASSET.packageName} file ${pin.file} does not match its qualified digest: expected ${pin.bytes} bytes/${pin.sha256}, got ${bytes.byteLength} bytes/${digest}`,
            )
        }
    }
}

function buildCounter(options: O200kBodyCounterLoadOptions): OrdinaryBodyCounter {
    const dependencyRoot = resolveDependencyRoot(options)
    // Version first: it is the cheaper check AND the more informative diagnosis, so a plain version
    // drift reports as one rather than as an opaque digest mismatch.
    const resolved = resolvedPackageVersion(dependencyRoot)
    if (resolved !== ASSET.packageVersion) {
        throw new OrdinaryBodyCounterInitializationError(
            "manifest-invalid",
            PROFILE_ID,
            `Qualified ${ASSET.packageName} version ${ASSET.packageVersion} does not match the resolved ${resolved}`,
        )
    }
    verifyDependencyIntegrity(dependencyRoot)
    return createOrdinaryBodyCounter(O200K_BODY_COUNTER_DESCRIPTOR, countO200kLiteral)
}

/**
 * A3's preparation path. The encoding MODULE is resident from this file's static import, so nothing
 * is loaded here — but preparation is no longer nominal: it establishes the dependency's counting
 * IDENTITY (version + vocabulary digest) before the registry admits it, at a measured 1.49 ms.
 */
export function loadO200kBodyCounter(
    options: O200kBodyCounterLoadOptions = {},
): Promise<OrdinaryBodyCounter> {
    return Promise.resolve(buildCounter(options))
}

/** The synchronous path, running the SAME gates. */
export function loadO200kBodyCounterSync(
    options: O200kBodyCounterLoadOptions = {},
): OrdinaryBodyCounter {
    return buildCounter(options)
}
