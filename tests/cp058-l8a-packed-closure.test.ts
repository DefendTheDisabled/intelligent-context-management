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
