import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    parseQualifiedInventory,
    vocabularyClosureDigest,
} from "../lib/accounting/qualified-inventory.js"
import {
    createPackageFixtureRoot,
    packageDependency,
    PACKAGE_DEPENDENCIES,
    PACKED_FILE_COUNT,
    runCopier,
} from "./cp058-packed-assets.js"

/**
 * CP-ctx-058 L8a item 1 — the packed closure became RECURSIVE, and this is the contract that keeps
 * that from being a widening.
 *
 * WHAT CHANGED AND WHY IT NEEDS ITS OWN SUITE. The build gate used to require every packed file to
 * be an IMMEDIATE plain file of one directory. CP-ctx-058 §9 gives each Phase-B vocabulary its own
 * subdirectory, so that check had to open — and it had been closing, incidentally, a set of paths
 * nobody had written down: `..`, absolute, drive-letter, duplicate-destination, case-collision,
 * symlink and cross-asset-overwrite. Opening the check reopens all of them unless each is closed
 * deliberately. Every clause below is one of those, with a negative that must reach ITS OWN gate and
 * a positive that proves the gate is not simply refusing everything.
 *
 * TWO READERS, ONE VERDICT. `qualified-inventory.ts` and `scripts/copy-runtime-assets.mjs` validate
 * the same file independently and deliberately (a build gate that verifies compiled output must not
 * depend on compiled output). That independence is only safe while they AGREE, and a duplicate-
 * profile defect has already exercised this seam once — the copier accepted an inventory the runtime
 * then refused, moving the failure from the build to the first session. So the declared-path and
 * collision rules are asserted against BOTH readers from one fixture table, and each negative
 * asserts the rule its message names, so a fixture that fails earlier on schema or mint cannot
 * masquerade as coverage.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SOURCE_ACCOUNTING = join(ROOT, "lib", "accounting")
const INVENTORY_FILE = "qualified-inventory.json"

const REAL_INVENTORY_TEXT = readFileSync(join(SOURCE_ACCOUNTING, INVENTORY_FILE), "utf8")
const REAL_INVENTORY = JSON.parse(REAL_INVENTORY_TEXT) as {
    assets: Record<string, any>[]
    profiles: Record<string, any>[]
}

/** The packed closure BEFORE this suite adds anything — single-homed with the other consumers. */
const BASELINE_PACKED_FILE_COUNT = PACKED_FILE_COUNT

/**
 * The loader this suite's demo vocabulary executes through — NAMED, and `gpt-tokenizer` specifically.
 *
 * Not "the first package asset": the `nested-loader-unpacked` case below turns on this loader also
 * carrying a DIRECT profile, which is true of `gpt-tokenizer` and deliberately false of the Phase-B
 * loaders, whose whole point is that liveness reaches them only through a vocabulary edge. Binding
 * by position would silently change what that case proves the moment another package asset lands.
 */
const DEMO_LOADER = packageDependency("gpt-tokenizer")

const DEMO_DIRECTORY = "demo-vocab"
const DEMO_PRIMARY = `${DEMO_DIRECTORY}/vocabulary.json`
const DEMO_CONFIG = `${DEMO_DIRECTORY}/nested/config.json`
const DEMO_MANIFEST = `${DEMO_DIRECTORY}/selected-profile.json`
const DEMO_PRIMARY_BYTES = '{"demo":"vocabulary"}\n'
const DEMO_CONFIG_BYTES = '{"demo":"config"}\n'

function digest(contents: string): string {
    return createHash("sha256").update(Buffer.from(contents)).digest("hex")
}

function pin(file: string, contents: string) {
    return { file, bytes: Buffer.byteLength(contents), sha256: digest(contents) }
}

/**
 * A licence this suite's demo asset SHARES with the real WebAssembly artifact.
 *
 * Deliberately shared rather than invented: the licence closure is a union precisely because two
 * assets built from one vendored crate set name the same file, and a suite that never exercises the
 * sharing cannot tell a working union from a gate that only ever sees one contributor.
 */
const SHARED_LICENSE = (() => {
    const wasm = REAL_INVENTORY.assets.find((asset) => asset.kind === "wasm")
    assert.ok(wasm, "fixture premise: the real inventory must carry a WebAssembly asset")
    const licence = wasm.licenses.find((entry: { file: string }) => entry.file === "ctok-MIT.txt")
    assert.ok(licence, "fixture premise: that asset must pin ctok-MIT.txt")
    return licence as { file: string; bytes: number; sha256: string }
})()

/**
 * Build a vocabulary asset, MINTING ITS IDENTITY THROUGH THE PRODUCT'S OWN RULE.
 *
 * `vocabularyClosureDigest` is the shipped function, not a re-implementation: a fixture that
 * computed the closure itself would assert against a contract the product never signed, and could
 * keep passing while the product's derivation moved underneath it. Overrides are applied BEFORE the
 * mint, so a test that perturbs one field gets a consistent asset whose only defect is that field —
 * otherwise the mint check fires first and the negative passes for the wrong reason.
 */
function demoVocabularyAsset(overrides: Record<string, unknown> = {}): Record<string, any> {
    const primary = pin(DEMO_PRIMARY, DEMO_PRIMARY_BYTES)
    const base = {
        kind: "vocabulary",
        ruleId: "demo-literal-r1",
        file: primary.file,
        bytes: primary.bytes,
        sha256: primary.sha256,
        dataFiles: [pin(DEMO_CONFIG, DEMO_CONFIG_BYTES)],
        loaderAssetId: DEMO_LOADER.assetId,
        manifestFile: DEMO_MANIFEST,
        manifestSchemaVersion: "cp-ctx-058:vocabulary-manifest-v1",
        source: {
            repository: "defendthedisabled/icm-test-vocabulary",
            revision: "0".repeat(40),
            evidenceRef: "tests/cp058-l8a-packed-closure.test.ts",
        },
        licenses: [SHARED_LICENSE],
        ...overrides,
    } as Record<string, any>
    const closureSha256 = vocabularyClosureDigest(base as never)
    return { assetId: `vocabulary-sha256:${closureSha256}`, ...base, closureSha256 }
}

function demoProfile(assetId: string, profileId = "demoVocabulary") {
    return {
        profileId,
        algorithmRevision: "demo-vocabulary-v1",
        assetId,
        evidenceRef: "tests/cp058-l8a-packed-closure.test.ts",
    }
}

/**
 * The manifest the copier will REQUIRE beside a vocabulary asset.
 *
 * ⚠ THIS IS HAND-WRITTEN PRODUCER OUTPUT, which is the shape SAMS `context-management:1048`
 * technique 11 warns about — so its risk is stated rather than hidden. It is tolerable here for one
 * reason: the failure mode is fail-CLOSED. A manifest that does not match is refused by
 * `readAndValidateManifest`, so a wrong fixture makes the positive case FAIL loudly; it cannot make
 * a negative case pass quietly. The `manifest mismatch` case below then proves the comparison
 * discriminates at all, so "the positive succeeded" is evidence the two agreed rather than evidence
 * that nothing was compared.
 */
function demoManifest(asset: Record<string, any>, profiles: Record<string, any>[]) {
    return {
        schemaVersion: asset.manifestSchemaVersion,
        asset: {
            assetId: asset.assetId,
            kind: asset.kind,
            ruleId: asset.ruleId,
            vocabulary: asset.file,
            bytes: asset.bytes,
            sha256: asset.sha256,
            dataFiles: asset.dataFiles,
            loaderAssetId: asset.loaderAssetId,
            closureSha256: asset.closureSha256,
        },
        profiles: profiles.map((profile) => ({
            profileId: profile.profileId,
            algorithmRevision: profile.algorithmRevision,
        })),
        source: asset.source,
        licenses: asset.licenses,
    }
}

function inventoryWith(assets: unknown[], profiles: unknown[]): string {
    const draft = JSON.parse(REAL_INVENTORY_TEXT)
    draft.assets.push(...assets)
    draft.profiles.push(...profiles)
    return JSON.stringify(draft, null, 4)
}

/** The demo bytes a healthy fixture ships, keyed by the path the inventory declares. */
function demoFiles(asset: Record<string, any>, profiles: Record<string, any>[]) {
    return {
        [DEMO_PRIMARY]: DEMO_PRIMARY_BYTES,
        [DEMO_CONFIG]: DEMO_CONFIG_BYTES,
        [DEMO_MANIFEST]: `${JSON.stringify(demoManifest(asset, profiles), null, 4)}\n`,
    }
}

function demoFixtureRoot(
    name: string,
    inventoryText: string,
    files: Record<string, string>,
): string {
    const root = createPackageFixtureRoot(name)
    writeFileSync(join(root, "lib", "accounting", INVENTORY_FILE), inventoryText)
    for (const [relativePath, contents] of Object.entries(files)) {
        const path = join(root, "lib", "accounting", "assets", ...relativePath.split("/"))
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, contents)
    }
    return root
}

type Verdict = { ok: true; message: "" } | { ok: false; message: string }

function compiledVerdict(inventoryText: string): Verdict {
    try {
        parseQualifiedInventory(inventoryText)
        return { ok: true, message: "" }
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
}

function copierVerdict(name: string, inventoryText: string, files: Record<string, string>): Verdict {
    const result = runCopier(demoFixtureRoot(name, inventoryText, files))
    return result.status === 0
        ? { ok: true, message: "" }
        : { ok: false, message: result.stderr }
}

/**
 * Drive BOTH readers at one inventory and require the same verdict, naming the rule each must reach.
 *
 * `rule` is asserted against each message, not merely "both threw": a fixture that trips the schema
 * version, the mint or a missing file would also make both throw, and would report as coverage of a
 * rule it never reached.
 */
function assertBothRefuse(name: string, inventoryText: string, rule: string, files: Record<string, string>) {
    const compiled = compiledVerdict(inventoryText)
    assert.equal(compiled.ok, false, `compiled reader accepted ${name}`)
    assert.match(compiled.message, new RegExp(rule), `compiled reader refused ${name} by another rule`)
    const copier = copierVerdict(name, inventoryText, files)
    assert.equal(copier.ok, false, `copier accepted ${name}`)
    assert.match(copier.message, new RegExp(rule), `copier refused ${name} by another rule`)
}

describe("CP-ctx-058 L8a - the declared-path contract, in both readers", () => {
    const HEALTHY_ASSET = demoVocabularyAsset()
    const HEALTHY_PROFILE = demoProfile(HEALTHY_ASSET.assetId)
    const HEALTHY_TEXT = inventoryWith([HEALTHY_ASSET], [HEALTHY_PROFILE])
    const HEALTHY_FILES = demoFiles(HEALTHY_ASSET, [HEALTHY_PROFILE])

    it("PREMISE: the healthy fixture really is nested, and both readers accept it", () => {
        // The positive control for every negative below. Without it each refusal is consistent with
        // a gate that rejects subdirectories outright, which is the behaviour this item REMOVED.
        assert.ok(DEMO_PRIMARY.includes("/"), "fixture premise: the primary must be in a subdirectory")
        assert.ok(DEMO_CONFIG.split("/").length === 3, "fixture premise: a data file must be two levels deep")
        assert.deepEqual(compiledVerdict(HEALTHY_TEXT), { ok: true, message: "" })
        const copier = copierVerdict("healthy", HEALTHY_TEXT, HEALTHY_FILES)
        assert.deepEqual(copier, { ok: true, message: "" })
    })

    const PATH_DEFECTS: { name: string; file: string; rule: string }[] = [
        { name: "an absolute POSIX path", file: "/etc/passwd", rule: "must be relative to its own root" },
        { name: "a drive-letter path", file: "C:/Windows/System32/x.json", rule: "must be relative to its own root" },
        { name: "a drive-relative path", file: "C:x.json", rule: "must be relative to its own root" },
        { name: "a UNC path", file: "//host/share/x.json", rule: "must be relative to its own root" },
        { name: "a parent-directory escape", file: "demo-vocab/../../escape.json", rule: 'must not contain a "\\.\\." segment' },
        { name: "a current-directory segment", file: "demo-vocab/./vocabulary.json", rule: 'must not contain a "\\." segment' },
        { name: "an empty segment", file: "demo-vocab//vocabulary.json", rule: "must not contain an empty path segment" },
        { name: "a backslash separator", file: "demo-vocab\\vocabulary.json", rule: "must use forward slashes" },
        { name: "a NUL byte", file: "demo-vocab/vocab\u0000.json", rule: "must not contain a NUL byte" },
    ]

    for (const defect of PATH_DEFECTS) {
        it(`refuses ${defect.name} as a vocabulary's governing file, in both readers`, () => {
            const asset = demoVocabularyAsset({ file: defect.file })
            const profile = demoProfile(asset.assetId)
            assertBothRefuse(
                `path-${defect.name.replace(/[^a-z]+/gi, "-")}`,
                inventoryWith([asset], [profile]),
                defect.rule,
                HEALTHY_FILES,
            )
        })
    }

    it("applies the same rule to a data file and to a package's pinned files", () => {
        // The rule is on the FIELD KIND, not on one field: every one of these strings becomes a
        // filesystem read, so a contract that covered only the governing file would leave the
        // auxiliary bytes and the installed-tree pins able to escape their roots.
        const dataDefect = demoVocabularyAsset({
            dataFiles: [{ ...pin(DEMO_CONFIG, DEMO_CONFIG_BYTES), file: "../../escape.json" }],
        })
        assertBothRefuse(
            "data-file-escape",
            inventoryWith([dataDefect], [demoProfile(dataDefect.assetId)]),
            'must not contain a "\\.\\." segment',
            HEALTHY_FILES,
        )

        const draft = JSON.parse(REAL_INVENTORY_TEXT)
        const packageAsset = draft.assets.find((asset: { kind: string }) => asset.kind === "package")
        assert.ok(packageAsset, "fixture premise: the real inventory must carry a package asset")
        packageAsset.pinnedFiles[0].file = "../../../etc/passwd"
        assertBothRefuse(
            "pinned-file-escape",
            JSON.stringify(draft, null, 4),
            'must not contain a "\\.\\." segment',
            HEALTHY_FILES,
        )
    })
})

describe("CP-ctx-058 L8a - destination collisions, in both readers", () => {
    const HEALTHY_ASSET = demoVocabularyAsset()
    const HEALTHY_FILES = demoFiles(HEALTHY_ASSET, [demoProfile(HEALTHY_ASSET.assetId)])

    it("refuses two data files that differ only in case", () => {
        const asset = demoVocabularyAsset({
            dataFiles: [
                pin(DEMO_CONFIG, DEMO_CONFIG_BYTES),
                pin(`${DEMO_DIRECTORY}/nested/CONFIG.json`, DEMO_CONFIG_BYTES),
            ],
        })
        assertBothRefuse(
            "case-collision-data-files",
            inventoryWith([asset], [demoProfile(asset.assetId)]),
            "collide on a case-insensitive filesystem",
            HEALTHY_FILES,
        )
    })

    it("refuses a manifest that collides with the governing file only in case", () => {
        const asset = demoVocabularyAsset({ manifestFile: DEMO_PRIMARY.toUpperCase() })
        assertBothRefuse(
            "case-collision-manifest",
            inventoryWith([asset], [demoProfile(asset.assetId)]),
            "collide on a case-insensitive filesystem",
            HEALTHY_FILES,
        )
    })

    it("refuses two ASSETS whose shipped closures collide, which neither could see alone", () => {
        // The per-asset checks above cannot reach this: each asset is individually well formed, and
        // only the union across assets shows that one destination has two claimants.
        const first = demoVocabularyAsset()
        const second = demoVocabularyAsset({
            ruleId: "demo-literal-r2",
            // Every path distinct from the first asset's EXCEPT one, which differs only in case.
            // An exact repeat would be caught by the same call under a different message, so the
            // fixture is built so that only the case-collision clause can fire.
            file: "demo-vocab-two/vocabulary.json",
            manifestFile: "demo-vocab-two/selected-profile.json",
            dataFiles: [pin(`${DEMO_DIRECTORY}/nested/CONFIG.json`, DEMO_CONFIG_BYTES)],
        })
        assertBothRefuse(
            "case-collision-across-assets",
            inventoryWith(
                [first, second],
                [demoProfile(first.assetId), demoProfile(second.assetId, "demoVocabularyTwo")],
            ),
            "the shipped asset closure names both",
            HEALTHY_FILES,
        )
    })

    it("ACCEPTS a licence shared by two assets, and refuses a second spelling of it", () => {
        // The positive half matters as much as the negative: the licence closure is a UNION, so an
        // exact repeat across assets is the expected case and must not be refused as a duplicate.
        const shared = demoVocabularyAsset()
        assert.equal(shared.licenses[0].file, SHARED_LICENSE.file)
        assert.deepEqual(compiledVerdict(inventoryWith([shared], [demoProfile(shared.assetId)])), {
            ok: true,
            message: "",
        })

        const misspelled = demoVocabularyAsset({
            licenses: [{ ...SHARED_LICENSE, file: SHARED_LICENSE.file.toUpperCase() }],
        })
        assertBothRefuse(
            "licence-case-collision",
            inventoryWith([misspelled], [demoProfile(misspelled.assetId)]),
            "collide on a case-insensitive filesystem",
            HEALTHY_FILES,
        )
    })

    it("refuses two assets that pin one licence file differently", () => {
        const disagreeing = demoVocabularyAsset({
            licenses: [{ ...SHARED_LICENSE, bytes: SHARED_LICENSE.bytes + 1 }],
        })
        assertBothRefuse(
            "licence-disagreement",
            inventoryWith([disagreeing], [demoProfile(disagreeing.assetId)]),
            "assets disagree about license",
            HEALTHY_FILES,
        )
    })
})

describe("CP-ctx-058 L8a - the recursive packed closure, at the filesystem", () => {
    const ASSET = demoVocabularyAsset()
    const PROFILE = demoProfile(ASSET.assetId)
    const TEXT = inventoryWith([ASSET], [PROFILE])
    const FILES = demoFiles(ASSET, [PROFILE])

    it("packs a nested closure: subdirectories created, every byte verified, set exact", () => {
        const root = demoFixtureRoot("nested-success", TEXT, FILES)
        const result = runCopier(root)
        assert.equal(result.status, 0, result.stderr)
        const report = JSON.parse(result.stdout)

        // The packed set grew by EXACTLY this asset's three files and nothing else.
        assert.equal(report.files.length, BASELINE_PACKED_FILE_COUNT + 3)
        const packed = new Set<string>(report.files.map((file: { path: string }) => file.path))
        for (const relativePath of [DEMO_PRIMARY, DEMO_CONFIG, DEMO_MANIFEST]) {
            assert.ok(
                packed.has(`dist/lib/accounting/assets/${relativePath}`),
                `packed set is missing ${relativePath}`,
            )
        }
        // Forward slashes in the REPORT, on every platform: the path a consumer reads back is one
        // spelling, not the host separator.
        for (const file of report.files) assert.ok(!file.path.includes("\\"), file.path)

        // The bytes actually arrived, in a real subdirectory, with the pinned content.
        const destination = join(root, "dist", "lib", "accounting", "assets")
        assert.ok(statSync(join(destination, DEMO_DIRECTORY)).isDirectory())
        assert.ok(statSync(join(destination, DEMO_DIRECTORY, "nested")).isDirectory())
        assert.equal(readFileSync(join(destination, ...DEMO_CONFIG.split("/")), "utf8"), DEMO_CONFIG_BYTES)
        // And nothing else was created beside them.
        assert.deepEqual(readdirSync(join(destination, DEMO_DIRECTORY)).sort(), [
            "nested",
            "selected-profile.json",
            "vocabulary.json",
        ])
    })

    it("refuses a stray file inside a packed subdirectory", () => {
        // The exactness property, which recursion could have silently dropped: before this item the
        // flat check compared one directory's names, and a nested tree has no names at that level.
        const result = runCopier(
            demoFixtureRoot("nested-stray", TEXT, {
                ...FILES,
                [`${DEMO_DIRECTORY}/nested/stray.json`]: "{}\n",
            }),
        )
        assert.equal(result.status, 1)
        assert.match(result.stderr, /Runtime source assets must contain exactly/)
        assert.match(result.stderr, /demo-vocab\/nested\/stray\.json/)
    })

    it("refuses a declared file that is missing from a subdirectory", () => {
        assert.ok(DEMO_CONFIG in FILES, "fixture premise: the healthy set must carry the data file")
        const withoutConfig = Object.fromEntries(
            Object.entries(FILES).filter(([relativePath]) => relativePath !== DEMO_CONFIG),
        )
        assert.equal(Object.keys(withoutConfig).length, Object.keys(FILES).length - 1)
        const result = runCopier(demoFixtureRoot("nested-missing", TEXT, withoutConfig))
        assert.equal(result.status, 1)
        assert.match(result.stderr, /Runtime source assets must contain exactly/)
    })

    it("refuses an empty directory, which set equality alone would not notice", () => {
        // A directory contributes no NAME to the file set, so a stray empty one passes exact set
        // equality. It is refused for the same reason a stray file is: the closure is the
        // inventory's exactly, never a superset.
        const root = demoFixtureRoot("nested-empty-directory", TEXT, FILES)
        mkdirSync(join(root, "lib", "accounting", "assets", DEMO_DIRECTORY, "hollow"))
        const result = runCopier(root)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /contains an empty directory: demo-vocab\/hollow/)
    })

    it("refuses a LINK inside the asset tree, by lstat rather than stat", () => {
        // The discriminating clause: a `stat` check FOLLOWS the link it is meant to refuse and would
        // report this junction as the real directory it points at, packing bytes from outside the
        // source tree while every digest still matched.
        const root = demoFixtureRoot("nested-link", TEXT, FILES)
        const assets = join(root, "lib", "accounting", "assets")
        const target = join(assets, DEMO_DIRECTORY, "nested")
        const link = join(assets, DEMO_DIRECTORY, "shadow")
        try {
            symlinkSync(target, link, "junction")
        } catch (error) {
            // A junction needs no elevation on Windows and none on POSIX; if the platform refuses
            // it, say so rather than reporting a pass this run never established.
            assert.fail(`could not create the link this case exists to refuse: ${String(error)}`)
        }
        assert.ok(statSync(link).isDirectory(), "fixture premise: stat must FOLLOW the link")
        const result = runCopier(root)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /must not contain a link: demo-vocab\/shadow/)
    })

    it("refuses a manifest whose content does not match the inventory's derivation", () => {
        // The control for `demoManifest`: without it, "the positive case succeeded" would be
        // consistent with a comparison that never happened.
        const tampered = JSON.parse(FILES[DEMO_MANIFEST])
        tampered.asset.ruleId = "demo-literal-r9"
        const result = runCopier(
            demoFixtureRoot("nested-manifest-mismatch", TEXT, {
                ...FILES,
                [DEMO_MANIFEST]: `${JSON.stringify(tampered, null, 4)}\n`,
            }),
        )
        assert.equal(result.status, 1)
        assert.match(result.stderr, /Runtime asset manifest does not match/)
    })

    it("keeps a package dependency OUT of the packed closure while serving as a loader", () => {
        // Graph liveness' second arm, end to end: the package asset carries a direct profile AND is
        // this vocabulary's loader, and it still contributes no packed byte. A build that folded it
        // into `files` would claim to have published bytes it never copied.
        const result = runCopier(demoFixtureRoot("nested-loader-unpacked", TEXT, FILES))
        assert.equal(result.status, 0, result.stderr)
        const report = JSON.parse(result.stdout)
        // EVERY declared dependency is reported and none packs a byte. Compared as a SET rather than
        // by position: with several loaders, an assertion about `[0]` would be satisfied while a
        // later dependency went unreported.
        assert.deepEqual(
            report.dependencies.map((entry: { packageName: string }) => entry.packageName).sort(),
            PACKAGE_DEPENDENCIES.map((asset) => asset.packageName).sort(),
        )
        for (const file of report.files) {
            assert.ok(
                !file.path.includes("node_modules"),
                `a dependency file reached the packed closure: ${file.path}`,
            )
        }
    })
})

/**
 * CP-ctx-058 L8a — THE IDENTITY CLOSURE AND THE LOADER EDGE.
 *
 * Separate from the path contract above because it answers a different question. Those cases ask
 * "can this inventory name a file it should not reach?"; these ask "can a DIFFERENT COUNTING RULE be
 * admitted under an UNCHANGED descriptor?" — the identity-alias defect an adversarial review found
 * in the first draft of this design, where minting from the primary vocabulary alone left
 * `loaderAssetId`, every `dataFiles` pin and `ruleId` outside the identity while every individual
 * byte still passed its own digest check.
 *
 * These rules existed at `3c2160f` but nothing exercised them, because no vocabulary existed to
 * exercise them with. The data half is what makes them load-bearing.
 */
describe("CP-ctx-058 L8a - the identity closure, the loader edge, and liveness", () => {
    const HEALTHY = demoVocabularyAsset()
    const PROFILE = demoProfile(HEALTHY.assetId)

    it("PREMISE: the real inventory ships four vocabularies whose loaders carry no direct profile", () => {
        // The positive control for the liveness cases below. Without it, "the loader is live" is
        // consistent with an inventory where every package also happens to carry its own profile —
        // which is true of `gpt-tokenizer` and deliberately false of both Phase-B loaders, and is
        // exactly the arm that makes a loader-only package asset legal at all.
        const vocabularies = REAL_INVENTORY.assets.filter((asset) => asset.kind === "vocabulary")
        assert.equal(vocabularies.length, 4)
        const profiledAssetIds = new Set(REAL_INVENTORY.profiles.map((entry) => entry.assetId))
        const loaders = new Set(vocabularies.map((asset) => asset.loaderAssetId))
        assert.equal(loaders.size, 2, "the four vocabularies share exactly two loaders")
        for (const loaderAssetId of loaders) {
            const loader = REAL_INVENTORY.assets.find((asset) => asset.assetId === loaderAssetId)
            assert.ok(loader, `loader ${loaderAssetId} must be a registered asset`)
            assert.equal(loader.kind, "package")
            assert.ok(
                !profiledAssetIds.has(loaderAssetId),
                `${loader.packageName} must be live ONLY through a vocabulary edge, not a direct profile`,
            )
        }
    })

    it("refuses a loaderAssetId that names no registered asset, in both readers", () => {
        const asset = demoVocabularyAsset({
            loaderAssetId: "package-sha256:" + "0".repeat(64),
        })
        const profile = demoProfile(asset.assetId)
        assertBothRefuse(
            "a dangling loader edge",
            inventoryWith([asset], [profile]),
            "which is not a registered asset",
            demoFiles(asset, [profile]),
        )
    })

    it("refuses a loaderAssetId that names a NON-package asset, in both readers", () => {
        // A WebAssembly artifact cannot execute a vocabulary. Without the kind check the reference
        // would resolve and the adapter would import something that is not a module at all.
        const wasm = REAL_INVENTORY.assets.find((entry) => entry.kind === "wasm")
        assert.ok(wasm, "fixture premise: the real inventory must carry a WebAssembly asset")
        const asset = demoVocabularyAsset({ loaderAssetId: wasm.assetId })
        const profile = demoProfile(asset.assetId)
        assertBothRefuse(
            "a wrong-kind loader edge",
            inventoryWith([asset], [profile]),
            "rather than a package dependency",
            demoFiles(asset, [profile]),
        )
    })

    it("refuses a vocabulary nothing counts through, in both readers", () => {
        // Liveness' first arm. An orphan is unverifiable weight whose failure no admission outcome
        // could ever report, so it must not ship.
        assertBothRefuse(
            "an orphan vocabulary",
            inventoryWith([HEALTHY], []),
            "carries no profile and is no live vocabulary's loader",
            demoFiles(HEALTHY, [PROFILE]),
        )
    })

    /**
     * THE MINT, PERTURBED ONE FIELD AT A TIME.
     *
     * Each case changes exactly one count-determining field and leaves `assetId`/`closureSha256` at
     * the ORIGINAL values, which is precisely the edit a careless author makes. The recompute must
     * catch every one. Asserting the rule name matters here more than anywhere else in this file: a
     * perturbation that tripped a path or licence rule instead would report as coverage of an
     * identity guarantee it never reached.
     */
    const MINT_PERTURBATIONS: { name: string; overrides: Record<string, unknown> }[] = [
        {
            // A DIFFERENT package asset than DEMO_LOADER, deliberately: swapping to the loader the
            // demo already names would change nothing and the case would pass for the wrong reason.
            // This is the review's own exhibit — a vocabulary pointed at another backend's package
            // while its descriptor stays byte-identical.
            name: "a swapped loader",
            overrides: { loaderAssetId: packageDependency("tiktoken").assetId },
        },
        { name: "a changed rule id", overrides: { ruleId: "demo-literal-r2" } },
    ]

    for (const perturbation of MINT_PERTURBATIONS) {
        it(`refuses ${perturbation.name} under the original identity, in both readers`, () => {
            const honest = demoVocabularyAsset(perturbation.overrides)
            // Re-attach the ORIGINAL identity to the perturbed closure: the defect is a changed rule
            // wearing an unchanged descriptor, not a malformed digest.
            const aliased = {
                ...honest,
                assetId: HEALTHY.assetId,
                closureSha256: HEALTHY.closureSha256,
            }
            if (aliased.closureSha256 === honest.closureSha256) {
                assert.fail(`${perturbation.name} did not change the closure digest at all`)
            }
            const profile = demoProfile(aliased.assetId)
            assertBothRefuse(
                perturbation.name,
                inventoryWith([aliased], [profile]),
                "does not match the closure it describes",
                demoFiles(aliased, [profile]),
            )
        })
    }

    it("refuses a changed data-file digest under the original identity, in both readers", () => {
        const honest = demoVocabularyAsset({
            dataFiles: [{ ...pin(DEMO_CONFIG, DEMO_CONFIG_BYTES), sha256: "a".repeat(64) }],
        })
        const aliased = {
            ...honest,
            assetId: HEALTHY.assetId,
            closureSha256: HEALTHY.closureSha256,
        }
        const profile = demoProfile(aliased.assetId)
        assertBothRefuse(
            "a changed data-file digest",
            inventoryWith([aliased], [profile]),
            "does not match the closure it describes",
            demoFiles(aliased, [profile]),
        )
    })

    it("treats a REORDERED dataFiles list as a new identity, in both readers", () => {
        // Order is hashed deliberately and not sorted: reordering is a change a reviewer should see
        // as a new identity rather than one the digest silently absorbs.
        const second = `${DEMO_DIRECTORY}/nested/second.json`
        const secondBytes = '{"demo":"second"}\n'
        const forward = demoVocabularyAsset({
            dataFiles: [pin(DEMO_CONFIG, DEMO_CONFIG_BYTES), pin(second, secondBytes)],
        })
        const reversed = demoVocabularyAsset({
            dataFiles: [pin(second, secondBytes), pin(DEMO_CONFIG, DEMO_CONFIG_BYTES)],
        })
        assert.notEqual(
            forward.assetId,
            reversed.assetId,
            "reordering dataFiles must mint a different identity",
        )
    })

    it("refuses a closureSha256 that is stale but AGREES with its own assetId", () => {
        // The confusable negative Rev 2 names: the RECOMPUTE is the gate, not the pair's agreement.
        // An inventory whose two identity fields merely match each other still fails, because both
        // were minted from a closure the inventory no longer describes.
        const stale = demoVocabularyAsset()
        const moved = demoVocabularyAsset({ ruleId: "demo-literal-r3" })
        const aliased = {
            ...moved,
            assetId: stale.assetId,
            closureSha256: stale.closureSha256,
        }
        assert.equal(
            aliased.assetId,
            `vocabulary-sha256:${aliased.closureSha256}`,
            "fixture premise: the two identity fields must AGREE with each other",
        )
        const profile = demoProfile(aliased.assetId)
        assertBothRefuse(
            "a self-consistent but stale closure digest",
            inventoryWith([aliased], [profile]),
            "does not match the closure it describes",
            demoFiles(aliased, [profile]),
        )
    })
})

/**
 * CP-ctx-058 L8a — THE BUILD GATE, DRIVEN AT REAL SHIPPED BYTES.
 *
 * The cases above drive fixtures. These drive the REAL vocabulary and the REAL dependency
 * attestation, because the claim being protected is about what this package publishes: L3's audit
 * established that a one-byte rank change moves a count while every functional test still passes, so
 * the digest gate is the only thing standing between a drifted asset and a session counting by a
 * different rule.
 */
describe("CP-ctx-058 L8a - the build refuses drifted Phase-B bytes", () => {
    it("refuses a ONE-BYTE change to a shipped vocabulary data file", () => {
        const root = createPackageFixtureRoot("vocab-one-byte")
        const target = join(
            root,
            "lib",
            "accounting",
            "assets",
            "glm-5-3",
            "tokenizer_config.json",
        )
        const original = readFileSync(target)
        // A single byte, inside a 761-byte configuration the identity closure commits to.
        const mutated = Buffer.from(original)
        mutated[mutated.length - 2] = mutated[mutated.length - 2] === 0x20 ? 0x09 : 0x20
        assert.notDeepEqual(mutated, original, "fixture premise: the byte must actually change")
        writeFileSync(target, mutated)
        const result = runCopier(root)
        assert.equal(result.status, 1, "the build accepted a drifted vocabulary data file")
        assert.match(result.stderr, /Runtime asset mismatch/)
        assert.match(result.stderr, /tokenizer_config\.json/)
    })

    it("POSITIVE CONTROL: the same fixture builds when that byte is left alone", () => {
        // Without this the refusal above is consistent with a fixture that could never build at all.
        const result = runCopier(createPackageFixtureRoot("vocab-one-byte-control"))
        assert.equal(result.status, 0, result.stderr)
        assert.equal(JSON.parse(result.stdout).files.length, PACKED_FILE_COUNT)
    })

    it("refuses an installed attestation whose SRI does not match the inventory", () => {
        const root = createPackageFixtureRoot("sri-mismatch")
        const lockPath = join(root, "node_modules", ".package-lock.json")
        const lock = JSON.parse(readFileSync(lockPath, "utf8"))
        const key = `node_modules/${packageDependency("tiktoken").packageName}`
        assert.ok(lock.packages[key], "fixture premise: the lock must carry the tiktoken row")
        lock.packages[key].integrity = "sha512-" + "A".repeat(86) + "=="
        writeFileSync(lockPath, JSON.stringify(lock))
        const result = runCopier(root)
        assert.equal(result.status, 1, "the build accepted a mismatched dependency attestation")
        assert.match(result.stderr, /Installed attestation integrity/)
        assert.match(result.stderr, /tiktoken/)
    })

    it("pins the module `tiktoken/lite` actually resolves to under this runtime", () => {
        // THE TRUST-ROOT CLAIM, MADE CHECKABLE. The inventory pins what the `./lite` export
        // condition resolves to plus the files that entry executes; getting that wrong produces NO
        // test failure, only a silently weaker root of trust. `tiktoken`'s export map offers a
        // `node` branch (`lite/tiktoken.cjs`) and an `edge-light`/`default` branch
        // (`lite/tiktoken.js`) that pull in DIFFERENT files, so which branch this runtime takes is
        // the whole question — and `package.json` is itself pinned, so the map cannot move silently.
        const loader = packageDependency("tiktoken")
        const resolved = fileURLToPath(import.meta.resolve(loader.entry))
        const pinned = loader.pinnedFiles.map((entry) => entry.file)
        assert.ok(
            resolved.endsWith(join("lite", "tiktoken.cjs")),
            `tiktoken/lite resolved to ${resolved}, which is not the pinned entry`,
        )
        assert.ok(
            pinned.includes("lite/tiktoken.cjs"),
            "the resolved entry must be a pinned file of its own asset",
        )
        // Its require chain and the bytes it reads at runtime, both pinned: the binding glue as a
        // pinned file, and the WebAssembly engine as the asset's own identity-bearing primary.
        assert.ok(pinned.includes("lite/tiktoken_bg.cjs"))
        assert.equal(loader.file, "lite/tiktoken_bg.wasm")
        // The UNUSED full-size engine must NOT be pinned: pinning a sibling the selected condition
        // cannot reach would claim coverage the runtime never exercises.
        assert.ok(!pinned.includes("tiktoken_bg.wasm"))
    })
})
