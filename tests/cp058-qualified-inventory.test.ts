import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    canonicalJson,
    expectedRuntimeManifest,
    parseQualifiedInventory,
    qualifiedAsset,
    qualifiedProfile,
    qualifiedProfilesForAsset,
    QUALIFIED_INVENTORY,
    QUALIFIED_INVENTORY_SCHEMA_VERSION,
    QualifiedInventoryError,
} from "../lib/accounting/qualified-inventory.js"
import {
    SELECTED_CTOK_V5_OPUS_ARTIFACT,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
    SELECTED_CTOK_V5_OPUS_LICENSES,
} from "../lib/accounting/selected-ctok-v5-opus.js"

const ACCOUNTING = new URL("../lib/accounting/", import.meta.url)
const INVENTORY_URL = new URL("qualified-inventory.json", ACCOUNTING)
const INVENTORY_TEXT = readFileSync(INVENTORY_URL, "utf8")
const LOADER_SOURCE = readFileSync(new URL("selected-ctok-v5-opus.ts", ACCOUNTING), "utf8")
const COPIER_SOURCE = readFileSync(
    new URL("../scripts/copy-runtime-assets.mjs", import.meta.url),
    "utf8",
)
const HEX64 = /[0-9a-f]{64}/

/** Parse the real inventory, apply one mutation, and hand it back to the same parser. */
function mutated(apply: (inventory: any) => void): string {
    const draft = JSON.parse(INVENTORY_TEXT)
    apply(draft)
    return JSON.stringify(draft)
}

describe("CP-ctx-058 INV — the checked-in qualified inventory", () => {
    it("parses and names exactly the asset and profile this package ships", () => {
        assert.equal(QUALIFIED_INVENTORY.schemaVersion, QUALIFIED_INVENTORY_SCHEMA_VERSION)
        // CP-ctx-058 A2 — two assets ship: the all-family artifact current counting uses, and the
        // retired `v5-only` artifact retained purely so a pre-L2 persisted epoch still resolves.
        assert.equal(QUALIFIED_INVENTORY.assets.length, 2)
        assert.equal(QUALIFIED_INVENTORY.profiles.length, 3)

        const opus = qualifiedProfile("claudeUtokV5Opus")
        const sonnet = qualifiedProfile("claudeUtokV5Sonnet")
        const allFamily = qualifiedAsset(opus.assetId)
        assert.equal(opus.family, 2)
        assert.equal(sonnet.family, 3)
        assert.equal(allFamily.file, "claude_utok_wasm_all_family.wasm")
        assert.equal(allFamily.bytes, 628_342)
        assert.equal(allFamily.manifestFile, "claude-utok-all-family.json")
        assert.equal(allFamily.requiredExports.length, 4)
        assert.equal(allFamily.licenses.length, 6)

        // THE FACADE SET ONE PREPARATION MAKES USABLE. Two profiles keyed to one `assetId` is what
        // makes A2's second facade cost no second dependency — structurally, not by convention.
        assert.deepEqual(
            qualifiedProfilesForAsset(allFamily.assetId).map((entry) => entry.profileId),
            ["claudeUtokV5Opus", "claudeUtokV5Sonnet"],
        )

        const retained = qualifiedProfile("selectedCtokV5Opus")
        const retainedAsset = qualifiedAsset(retained.assetId)
        assert.equal(retained.algorithmRevision, "utok-wasm-v5-only-v1")
        assert.equal(retainedAsset.file, "claude_utok_wasm_v5.wasm")
        assert.equal(retainedAsset.bytes, 543_926)
        assert.notEqual(retainedAsset.assetId, allFamily.assetId)
        // Its own dependency, so its failure cannot disable the artifact current counting uses.
        assert.deepEqual(
            qualifiedProfilesForAsset(retainedAsset.assetId).map((entry) => entry.profileId),
            ["selectedCtokV5Opus"],
        )
    })

    it("keeps the descriptor and artifact its ~20 consumers already depend on", () => {
        assert.deepEqual(SELECTED_CTOK_V5_OPUS_DESCRIPTOR, {
            profileId: "selectedCtokV5Opus",
            algorithmRevision: "utok-wasm-v5-only-v1",
            assetId: "wasm-sha256:72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
        })
        assert.deepEqual(SELECTED_CTOK_V5_OPUS_ARTIFACT, {
            file: "claude_utok_wasm_v5.wasm",
            bytes: 543_926,
            sha256: "72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
            family: 2,
        })
        assert.equal(SELECTED_CTOK_V5_OPUS_LICENSES.length, 6)
    })

    it("drives the shipped runtime manifest, and that comparison can fail", () => {
        const shipped = JSON.parse(
            readFileSync(new URL("assets/selected-ctok-v5-opus.json", ACCOUNTING), "utf8"),
        )
        const derived = expectedRuntimeManifest(SELECTED_CTOK_V5_OPUS_DESCRIPTOR.assetId)
        assert.equal(canonicalJson(shipped), canonicalJson(derived))

        // CONFUSABLE NEGATIVE through the same comparison. Without it, two sides that degraded
        // together — an empty derived manifest against an empty shipped one — would read as
        // agreement; this proves the comparison discriminates a single changed field.
        const tampered = JSON.parse(JSON.stringify(shipped))
        tampered.provenance.sourcePath = "different/source"
        assert.notEqual(canonicalJson(tampered), canonicalJson(derived))
    })

    it("re-parses its own bytes, so the rejections below are not a parser that refuses everything", () => {
        const reparsed = parseQualifiedInventory(INVENTORY_TEXT)
        assert.equal(reparsed.profiles[0]!.profileId, "claudeUtokV5Opus")
        // An INDEPENDENT pin, not the parsed value compared against itself — a self-referential
        // control would pass against any bytes the parser happened to accept.
        assert.equal(
            reparsed.assets[0]!.sha256,
            "7b55ece284358392ddae7a20457dd1a4acc77425921a625e0d09aaa7e6a10f33",
        )
    })

    it("refuses a foreign schema version", () => {
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => (i.schemaVersion = "cp-ctx-058:other"))),
            QualifiedInventoryError,
        )
    })

    it("refuses a dependency id that does not encode its own artifact digest", () => {
        // The minting rule (EP-D-ii) made mechanical: a changed asset MUST mint a new id, so an id
        // that names one artifact while pinning another is unwritable rather than discouraged.
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => {
                        i.assets[0].sha256 = "a".repeat(64)
                    }),
                ),
            /assetId must be/,
        )
    })

    it("refuses an empty license closure", () => {
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => (i.assets[0].licenses = []))),
            /licenses must not be empty/,
        )
    })

    it("refuses a profile that names no registered asset", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.profiles[0].assetId = "wasm-sha256:" + "b".repeat(64))),
                ),
            /names no registered asset/,
        )
    })

    it("refuses a repeated profile id and a non-integer family", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => i.profiles.push(JSON.parse(JSON.stringify(i.profiles[0])))),
                ),
            /profiles repeat/,
        )
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => (i.profiles[0].family = 2.5))),
            /family must be a non-negative safe integer/,
        )
    })

    it("is the single home: neither former home still hard-codes a digest", () => {
        // INSTRUMENT CONTROL FIRST. A "no hex64 here" assertion proves nothing unless the pattern
        // can fire at all, so name the intended witness before reading the negatives.
        assert.match(INVENTORY_TEXT, HEX64, "the inventory must carry the digests it now homes")

        assert.doesNotMatch(LOADER_SOURCE, HEX64)
        assert.doesNotMatch(COPIER_SOURCE, HEX64)
        // ...and both reach that single home rather than having simply dropped the closure.
        assert.match(LOADER_SOURCE, /qualified-inventory\.js/)
        assert.match(COPIER_SOURCE, /qualified-inventory\.json/)
    })
})
