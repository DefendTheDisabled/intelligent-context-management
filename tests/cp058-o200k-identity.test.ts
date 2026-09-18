import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    loadO200kBodyCounterSync,
    O200K_BODY_COUNTER_DESCRIPTOR,
} from "../lib/accounting/o200k-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { qualifiedPackageAsset } from "../lib/accounting/qualified-inventory.js"
import {
    createPackageFixtureRoot,
    dependencyStubFiles,
    PACKAGE_DEPENDENCIES,
    PACKED_FILE_COUNT,
    runCopier,
} from "./cp058-packed-assets.js"

/**
 * CP-ctx-058 L3 FIXES — the package dependency's COUNTING IDENTITY, established at both gates.
 *
 * ⚠ WHAT THIS SUITE EXISTS TO INVERT. L3 pinned the vocabulary in the inventory and verified it
 * nowhere. The audit changed ONE rank byte (`180020`, `" hardcover"` → `" hardcovez"`) and measured
 * the result: the original text's count went 1 → 2 while `npm run build` SUCCEEDED (copier included),
 * runtime preparation SUCCEEDED with no synchronous fallback, the epoch kept the original `assetId`,
 * and all 57 reference plans PASSED. Only a separate vocabulary-hash test noticed — which is a test
 * about the tree, not a gate on admission.
 *
 * The table below is that table inverted, driven through the real copier and the real preparation
 * path rather than through a reproduction of them. Its rows are the acceptance criterion.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * THE dependency this suite is about, resolved from the DESCRIPTOR it drives.
 *
 * Not "the first package asset in the inventory", which is what this read before Phase B declared
 * three of them. Taking it from `O200K_BODY_COUNTER_DESCRIPTOR.assetId` means the tree this suite
 * corrupts is necessarily the tree the counter under test loads: a fixture aiming at the wrong
 * dependency cannot be written here, rather than being a mistake to avoid.
 */
const O200K_DEPENDENCY = qualifiedPackageAsset(O200K_BODY_COUNTER_DESCRIPTOR.assetId)
const O200K_STUB_FILES = dependencyStubFiles(O200K_DEPENDENCY)
const PACKAGE_SOURCE = join(ROOT, "node_modules", O200K_DEPENDENCY.packageName)

/** A dependency root the preparation gate may legitimately be pointed at and corrupted. */
function dependencyRootFixture(name: string): string {
    const root = mkdtempSync(join(tmpdir(), `cp058-dep-${name}-${process.pid}-`))
    for (const file of O200K_STUB_FILES) {
        const destination = join(root, file)
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(join(PACKAGE_SOURCE, file), destination)
    }
    return root
}

/** Flip one byte, so the mutation is a changed RULE rather than a truncated or absent file. */
function flipOneByte(path: string): void {
    const bytes = readFileSync(path)
    const index = Math.floor(bytes.byteLength / 2)
    bytes[index] = bytes[index] === 0x61 ? 0x62 : 0x61
    writeFileSync(path, bytes)
}

function prepare(dependencyRoot: string) {
    return () => loadO200kBodyCounterSync({ dependencyRoot })
}

describe("CP-ctx-058 L3 fixes — identity at the PREPARATION gate", () => {
    it("POSITIVE CONTROL: a clean dependency root prepares and counts", () => {
        const counter = loadO200kBodyCounterSync({ dependencyRoot: dependencyRootFixture("clean") })
        assert.equal(counter.profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId)
        assert.equal(counter.count("hello world"), 2)
    })

    it("REFUSES a changed vocabulary byte — the case that passed everything in L3", () => {
        const root = dependencyRootFixture("vocabulary")
        flipOneByte(join(root, O200K_DEPENDENCY.file))
        assert.throws(prepare(root), (error: any) => {
            assert.equal(error.code, "asset-integrity")
            assert.match(error.message, /does not match its qualified digest/)
            return true
        })
    })

    it("REFUSES a changed entry-module byte", () => {
        // The entry module names WHICH ranks module is loaded, so it determines the rule as surely as
        // the ranks do. Verifying the vocabulary alone would leave this open.
        const root = dependencyRootFixture("entry")
        flipOneByte(join(root, "esm/encoding/o200k_base.js"))
        assert.throws(prepare(root), (error: any) => {
            assert.equal(error.code, "asset-integrity")
            assert.match(error.message, /esm[\\/]encoding[\\/]o200k_base\.js|esm\/encoding/)
            return true
        })
    })

    it("REFUSES a changed installed VERSION, and reports it as a version drift", () => {
        const root = dependencyRootFixture("version")
        const manifestPath = join(root, "package.json")
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
        manifest.version = "3.4.1"
        writeFileSync(manifestPath, JSON.stringify(manifest))
        assert.throws(prepare(root), (error: any) => {
            assert.equal(error.code, "manifest-invalid")
            // The version check runs FIRST deliberately: the digest would also have caught this, but
            // "3.4.0 does not match 3.4.1" is the diagnosis an operator can act on.
            assert.match(error.message, /3\.4\.0 does not match the resolved 3\.4\.1/)
            return true
        })
    })

    it("a refused dependency is DEPENDENCY-LOCAL: the Claude facades are unaffected", async () => {
        const root = dependencyRootFixture("isolation")
        flipOneByte(join(root, O200K_DEPENDENCY.file))
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: { warn() {} },
            profiles: [
                {
                    descriptor: O200K_BODY_COUNTER_DESCRIPTOR,
                    load: () => Promise.resolve(loadO200kBodyCounterSync({ dependencyRoot: root })),
                    loadSync: () => loadO200kBodyCounterSync({ dependencyRoot: root }),
                },
            ],
        })
        const preparation = await registry.prepareDescriptor(O200K_BODY_COUNTER_DESCRIPTOR)
        assert.equal(preparation?.ready, false)
        assert.equal(preparation?.failure?.code, "asset-integrity")

        // A GPT route now receives a TRUTHFUL declared fallback rather than a different rule's count.
        const gpt = registry.selectPreferred({
            providerId: "openai",
            modelId: "gpt-6-astra",
            apiModelId: null,
        })
        assert.equal(gpt.counter, registry.legacy)
        assert.equal(gpt.fallbackCause, "engine-unavailable")
    })
})

describe("CP-ctx-058 L3 fixes — identity at the BUILD gate", () => {
    function fixtureWith(name: string, corrupt: (root: string) => void) {
        const root = createPackageFixtureRoot(name)
        corrupt(root)
        return runCopier(root)
    }

    const stub = (root: string, file: string) =>
        join(root, "node_modules", O200K_DEPENDENCY.packageName, file)

    it("POSITIVE CONTROL: an untouched fixture builds", () => {
        const result = fixtureWith("build-clean", () => {})
        assert.equal(result.status, 0, result.stderr)
        const report = JSON.parse(result.stdout)
        // EVERY declared dependency is reported, attested, and NOT among the packed files. Asserted
        // over the whole set rather than `[0]`: the copier verifies every package asset, so a claim
        // about the first one would pass while a later one went unattested.
        assert.equal(report.dependencies.length, PACKAGE_DEPENDENCIES.length)
        for (const dependency of report.dependencies) {
            assert.equal(dependency.attestation.state, "attested", dependency.packageName)
        }
        assert.equal(report.files.length, PACKED_FILE_COUNT)
    })

    it("REFUSES a changed vocabulary byte", () => {
        const result = fixtureWith("build-vocabulary", (root) =>
            flipOneByte(stub(root, O200K_DEPENDENCY.file)),
        )
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /Runtime asset mismatch/)
    })

    it("REFUSES a changed entry-module byte", () => {
        const result = fixtureWith("build-entry", (root) =>
            flipOneByte(stub(root, "esm/encoding/o200k_base.js")),
        )
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /Runtime asset mismatch/)
    })

    it("REFUSES a changed installed VERSION", () => {
        const result = fixtureWith("build-version", (root) => {
            const path = stub(root, "package.json")
            const manifest = JSON.parse(readFileSync(path, "utf8"))
            manifest.version = "3.4.1"
            writeFileSync(path, JSON.stringify(manifest))
        })
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /Runtime asset mismatch/)
    })

    it("REFUSES a changed installed-lock SRI, and reports an ABSENT lock as unattested", () => {
        // The attestation limb: `.package-lock.json` is npm's record of what it installed. A mismatch
        // means the tree is not the one the inventory qualified.
        const mismatched = fixtureWith("build-sri", (root) => {
            const path = join(root, "node_modules", ".package-lock.json")
            const lock = JSON.parse(readFileSync(path, "utf8"))
            lock.packages[`node_modules/${O200K_DEPENDENCY.packageName}`].integrity =
                "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="
            writeFileSync(path, JSON.stringify(lock))
        })
        assert.notEqual(mismatched.status, 0)
        assert.match(mismatched.stderr, /Installed attestation integrity/)

        // ABSENCE IS NOT A PASS, and not a refusal either — it is reported, so a build that could not
        // make the claim does not look like one that made it.
        const absent = fixtureWith("build-nolock", (root) => {
            writeFileSync(join(root, "node_modules", ".package-lock.json"), "")
        })
        assert.notEqual(absent.status, 0, "a malformed lock is a hard error, not an absent one")

        const removed = fixtureWith("build-lock-removed", (root) => {
            const path = join(root, "node_modules", ".package-lock.json")
            writeFileSync(path, JSON.stringify({ packages: {} }))
        })
        assert.equal(removed.status, 0, removed.stderr)
        const report = JSON.parse(removed.stdout)
        // The emptied lock names NO dependency, so every one of them reports unattested. Over the
        // whole set for the same reason as the positive control: `[0]` would be satisfied by a
        // build that still attested the others from somewhere.
        assert.equal(report.dependencies.length, PACKAGE_DEPENDENCIES.length)
        for (const dependency of report.dependencies) {
            assert.equal(dependency.attestation.state, "unattested", dependency.packageName)
            assert.match(dependency.attestation.reason, /no entry for/)
        }
    })
})
