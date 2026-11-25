import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { spawnSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { observe, productionFixture } from "./cp054-production-fixture.js"
import { getSessionFilePath } from "../lib/state/persistence.js"
import { restoreFromPersistence } from "../lib/state/state.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import { saveSessionState } from "./v1-sidecar-save.js"

/**
 * CP-ctx-058 L6c — §5.6 population (e): the `BOUND_V6` → `BOUND_V7` DOMAIN HOP.
 *
 * L6b moved the bound-fingerprint domain tag because v7 REMOVES a payload key (`legacyPathEffects`)
 * and canonical serialization sorts by key, so a removed key moves the digest exactly as an added
 * one does. §5.5's claim is that this is free: a stored bound fingerprint is write-once PROVENANCE,
 * "a v6-derived string and a v7-derived one never meet", no corpus is invalidated, no migration is
 * owed, `PERSISTED_VERSION` is unchanged and record-integrity validation is untouched.
 *
 * §7.56 DE-RISKED that claim by census — every `originBoundFingerprint` occurrence in `lib/` is a
 * write or a shape check, and nothing recomputes or compares a stored one — but a census establishes
 * that no code PATH rehashes; it does not establish that a real pre-L6b sidecar is admitted by this
 * build unchanged. That is what these cases measure, through real producers on both sides.
 *
 * ⚠ HOW THE OLD SIDE IS PRODUCED, AND WHY NOT THE TWO ROUTES THE PLAN NAMED. The plan offered an
 * esbuild bundle of `bind.ts` + `staged-queue.ts` + `persistence.ts` at the pin, or a detached
 * `aa4b993` checkout with its own `node_modules`. The bundle route is UNSOUND, measured rather than
 * assumed: `git diff --name-only aa4b993..HEAD -- lib` lists TWENTY modules — `bind.ts`,
 * `fingerprints.ts`, `staged-queue.ts`, `context-count.ts`, `ordinary-accounting.ts` and
 * `post-management-baseline.ts` among them — so a three-module bundle would load the other seventeen
 * from HEAD and mix two builds inside one measurement. `cp058-bound-v6-overlay.mjs` instead serves
 * EVERY tracked `lib/**.ts` from Git at the pin in one module realm, and fails the run if any path
 * the pin never had slips through. The test helpers are byte-identical at the pin
 * (`git diff --name-only aa4b993..HEAD -- tests/cp054-production-fixture.ts
 * tests/ordinary-epoch-fixture.ts` is empty), so driving the current fixture under the overlay is
 * driving the old build's own fixture.
 */

const PIN = "030fa7de2529e108c8616af1754a028efb0f9d64"

/**
 * The `originBoundFingerprint` the PIN produces — pinned code reading PINNED DATA.
 *
 * Anchored as a literal at L8a, when the overlay was found to pin `lib/**.ts` but not the inventory
 * JSON those modules read from disk. Before that fix the pinned reader loaded the WORKING TREE's
 * inventory; once the trust root's schema moved, the producer failed outright. A pair of runs that
 * merely agree with each other cannot distinguish "pinned build" from "two identical chimeras", so
 * the historical digest is asserted directly.
 */
const PINNED_BOUND_DIGEST = "623dfc85071440b4839e9f746f69d9e1f5794c0e49c3ef8025e41caaa85010c6"

type Produced = {
    sessionId: string
    raw: any[]
    live: any[]
    sidecar: any
    records: Array<{
        kind: string
        originProof: { kind: string; originBoundFingerprint: string }
        recordIntegrityFingerprint: string
        anchorMessageId: string
    }>
}

const runs = new Map<string, Produced>()

/**
 * The SAME producer script under two builds. `overlay: true` pins every `lib/**.ts` at `aa4b993`;
 * `overlay: false` is this build, untouched. One script, two builds — so nothing in the harness
 * differs between the arms and a difference in output can only come from the source under it.
 */
function produce(overlay: boolean, tag = overlay ? "old" : "new"): Produced {
    const cached = runs.get(tag)
    if (cached) return structuredClone(cached)
    const imports = ["--import", "./tests/xdg-isolate.mjs", "--import", "tsx"]
    if (overlay) imports.push("--import", "./tests/cp058-bound-v6-overlay.mjs")
    const child = spawnSync(process.execPath, [...imports, "./tests/cp058-bound-v6-producer.ts"], {
        cwd: new URL("../", import.meta.url),
        env: { ...process.env, ...(overlay ? { CP058_BOUND_V6_OVERLAY: "1" } : {}) },
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
    })
    assert.equal(child.status, 0, child.stderr)
    if (overlay) {
        // PREMISE, NOT DECORATION. A producer that silently ran THIS build would satisfy every
        // "carried unchanged" assertion below for the wrong reason — the two sides would simply be
        // the same build. The overlay reports how many pinned modules it served and fails the run
        // (exit 90/91) if it served none or let a new-at-pin path through.
        assert.match(
            child.stderr,
            /CP058 bound-v6 overlay: [1-9]\d* pinned source module\(s\), 0 new-at-pin/,
            "PREMISE: the pinned overlay genuinely served the old build",
        )
    }
    const result = JSON.parse(child.stdout) as Produced
    runs.set(tag, result)
    return structuredClone(result)
}

describe("CP-ctx-058 L6c — §5.6 population (e): the bound-fingerprint domain hop", () => {
    it("historical resolution admits the retired pinned helper and refuses a confusable new-at-pin module", () => {
        for (const modernDependency of [false, true]) {
            const child = spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/xdg-isolate.mjs",
                "--import", "./tests/cp058-bound-v6-overlay.mjs", "--input-type=module", "--eval",
                `const ids = await import('./lib/message-ids.ts');
                 await import('./lib/accounting/qualified-inventory.ts');
                 ${modernDependency ? "await import('./lib/state/accumulation-zeroing.ts');" : ""}
                 console.log(typeof ids.assignMessageRefs);`], {
                cwd: new URL("../", import.meta.url), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
                env: { ...process.env, CP058_BOUND_V6_OVERLAY: "1" },
            })
            assert.equal(child.stdout.trim(), "function", "the same child genuinely loaded the retired pinned ref producer")
            assert.equal(child.status, modernDependency ? 91 : 0, child.stderr)
            if (modernDependency) assert.match(child.stderr, /1 module\(s\) unexpectedly new-at-pin: lib\/state\/accumulation-zeroing\.ts/)
            else assert.match(child.stderr, /[1-9]\d* pinned source module\(s\), 0 new-at-pin, 1 pinned data input\(s\)/)
        }
    })

    it("the hop is REAL and the instrument DISCRIMINATES: same script, two builds, two digests", async () => {
        // ⚠ THE DETERMINISM CONTROL COMES FIRST, because without it "old differs from new" is not
        // evidence of anything. The fixture mints a random session id per run, so if session
        // identity entered the hashed payload every pair of runs would differ and the comparison
        // below would be void. Two runs of THIS build, with demonstrably different session ids, must
        // produce the SAME digest.
        const newA = produce(false, "new")
        const newB = produce(false, "new-second-run")
        assert.notEqual(
            newA.sessionId,
            newB.sessionId,
            "PREMISE: the two control runs really are separate sessions",
        )
        assert.equal(
            newA.records[0].originProof.originBoundFingerprint,
            newB.records[0].originProof.originBoundFingerprint,
            "CONTROL: the digest is deterministic, so an inequality below means the DOMAIN moved",
        )

        const old = produce(true)
        assert.equal(old.records[0].kind, "exact-compress", "PREMISE: the old build bound a real record")
        assert.ok(
            old.records[0].originProof.originBoundFingerprint,
            "PREMISE: the old bind stamped an origin proof",
        )
        assert.notEqual(
            old.records[0].originProof.originBoundFingerprint,
            newA.records[0].originProof.originBoundFingerprint,
            `the ${PIN.slice(0, 7)} digest and this build's differ — the domain tag moved with the payload`,
        )
        // §5.5: "PERSISTED_VERSION is UNCHANGED by this hop." Measured on both sides rather than
        // inferred from an unchanged constant, which §5.5 explicitly forbids relying on.
        assert.equal(old.sidecar.persistedVersion, 7)
        assert.equal(newA.sidecar.persistedVersion, 7)
        // THE WITNESS. This exact digest is what the pin produces when pinned code reads PINNED DATA.
        // Anchored as a literal so a future re-pin, or a silent loss of the overlay's data
        // substitution, cannot leave the pair merely self-consistent and still look correct.
        assert.equal(
            old.records[0].originProof.originBoundFingerprint,
            PINNED_BOUND_DIGEST,
            "the pinned digest is the witness that pinned code ran on pinned data",
        )
    })

    it("PERTURBATION: a working-tree inventory edit leaves the pinned producer's output unchanged", async () => {
        // CP-ctx-058 L8a, R-G1's perturbation control. The overlay serves
        // `lib/accounting/qualified-inventory.json` from Git at the pin, so a pinned producer must be
        // INDIFFERENT to whatever the working tree currently holds.
        //
        // WHAT THIS ADDS, AND WHAT SUPPLIES THE DISCRIMINATION. The negative arm was measured before
        // the fix: with the overlay pinning modules but NOT this data, the pinned reader threw
        // `schemaVersion must be "…-v1", got "…-v2"` at module scope — after reporting 80 pinned
        // modules and 0 new-at-pin — and the producer exited 1. That is what discriminates. This case
        // is its complement: a live working-tree edit does not reach the pinned run at all.
        //
        // The edit is deliberately PARSE-PRESERVING. `node --test` runs test FILES concurrently, so a
        // structurally invalid inventory would break any file reading it during this window. A
        // stronger corruption would not buy more here anyway: an unsubstituted read fails on the
        // SCHEMA before it could ever reach a byte-level difference.
        const inventoryUrl = new URL("../lib/accounting/qualified-inventory.json", import.meta.url)
        const original = await readFile(inventoryUrl)
        const baseline = produce(true, "perturb-baseline")
        try {
            await writeFile(inventoryUrl, Buffer.concat([original, Buffer.from("\n")]))
            const perturbed = produce(true, "perturb-run")
            assert.equal(
                perturbed.records[0].originProof.originBoundFingerprint,
                baseline.records[0].originProof.originBoundFingerprint,
                "a working-tree inventory edit must not reach a pinned producer",
            )
            assert.equal(
                perturbed.records[0].originProof.originBoundFingerprint,
                PINNED_BOUND_DIGEST,
                "and the unchanged output is still the pin's own digest, not merely self-consistent",
            )
            assert.equal(perturbed.sidecar.persistedVersion, baseline.sidecar.persistedVersion)
        } finally {
            await writeFile(inventoryUrl, original)
        }
    })

    it("no twin field ever reached DISK at the pin, so removing it cannot orphan persisted data", async () => {
        // L6c-2 established this at `54a33bc` for session context. `aa4b993` is the sharper pin: the
        // twin is fully live in `lib/` there AND `legacyPathEffects` is a member of the bound
        // fingerprint's hashed payload. If any of it were persisted — in the session block or inside
        // a compression record — §5.5's removal would strand a field in the deployed corpus.
        const old = produce(true)
        const bytes = JSON.stringify(old.sidecar)
        for (const key of [
            "ordinaryCounterpart",
            "legacyPathEffects",
            "legacyBasis",
            "legacyTokens",
            "legacyCount",
        ]) {
            assert.ok(!bytes.includes(key), `the pre-L6b writer never persisted ${key}`)
        }
        // CONTROL on the same search over the same text: a wrong-shaped haystack would report every
        // key absent, which is exactly what a real omission looks like.
        assert.ok(bytes.includes("originBoundFingerprint"), "CONTROL: the search reports presence too")
        assert.ok(bytes.includes("ordinaryCounterEpoch"), "CONTROL: and again, on a session-block key")
    })

    it("this build ADMITS a BOUND_V6 sidecar, CARRIES its origin digest unrehashed, and renders it identically", async () => {
        const old = produce(true)
        const f = productionFixture()
        f.raw = old.raw as any

        // The old build's own bytes, handed to this build's reader through the ordinary path.
        const path = getSessionFilePath(f.state.sessionId!)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, JSON.stringify(old.sidecar))

        assert.ok(
            await restoreFromPersistence(f.state, f.state.sessionId!, f.logger, f.raw),
            "REFUSES NOTHING: a pre-L6b sidecar is admitted",
        )
        assert.equal(f.state.persistedStateUnreadable, null)

        const restored: any = f.state.outputAuthority.records[0]
        assert.equal(f.state.outputAuthority.records.length, 1)
        assert.equal(restored.kind, "exact-compress")

        // ⚠ THE CENTRAL CLAIM. The stored digest is PROVENANCE: it must come back exactly as the old
        // build minted it, and must NOT have been re-derived under this build's domain.
        assert.equal(
            restored.originProof.originBoundFingerprint,
            old.records[0].originProof.originBoundFingerprint,
            "the v6-minted origin digest is CARRIED verbatim",
        )
        assert.notEqual(
            restored.originProof.originBoundFingerprint,
            produce(false).records[0].originProof.originBoundFingerprint,
            "…and is NOT rehashed into this build's domain — the two never meet",
        )
        // Record-integrity validation is untouched by the hop (§5.5), so the stored integrity digest
        // also survives and the graph still validates against real target raw.
        assert.equal(
            restored.recordIntegrityFingerprint,
            old.records[0].recordIntegrityFingerprint,
            "record integrity is not recomputed either",
        )
        const replay = validateOutputAuthorityCandidateGraph(
            f.state.outputAuthority,
            buildRawMessageIndex(f.raw),
        )
        assert.equal(replay.activeBlocks.size, 1, "the restored graph validates and its block is live")

        // …and the session PRESENTS the same thing the old build presented. Compared against the OLD
        // build's own render, captured in its own process, rather than against a second projection
        // helper on this side.
        assert.deepEqual(
            observe(f, f.raw).model,
            old.live,
            "this build renders a v6-bound record exactly as the pinned build did",
        )
    })

    it("a subsequent save by THIS build leaves the v6 record's stored digests untouched", async () => {
        // The other half of §12.1's question: what the new build WRITES after admitting old bytes.
        // A reader that carried the digest but a writer that re-stamped it on the next save would
        // rewrite provenance one ordinary save after resume — invisible at the read.
        const old = produce(true)
        const f = productionFixture()
        f.raw = old.raw as any
        const path = getSessionFilePath(f.state.sessionId!)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, JSON.stringify(old.sidecar))
        assert.ok(await restoreFromPersistence(f.state, f.state.sessionId!, f.logger, f.raw))

        // ⚠ THE LIVENESS CONTROL, AND IT IS LOAD-BEARING RATHER THAN DECORATIVE. Every "preserved"
        // assertion below is also satisfied by a writer that never ran, because the file would then
        // still hold the OLD bytes and the old digests would of course still be in them. So a
        // distinctive value is put on the restored state first: the stored counter must NOT hold it
        // before the save and MUST after, which no no-op can produce. The premise reads the field,
        // not the whole file: a short number searched in the bytes can occur by chance inside a
        // millisecond timestamp or a hex digest (a four-digit sentinel did, once, in a Full run).
        const SENTINEL = 987_654_321
        const before = await readFile(path, "utf8")
        const storedBefore = JSON.parse(before).session.stats.manageTokenCounter
        assert.equal(typeof storedBefore, "number", "PREMISE: the old sidecar stores the counter the sentinel replaces")
        assert.notEqual(storedBefore, SENTINEL, "PREMISE: the stored counter is not already the sentinel")
        ;(f.state.stats as any).manageTokenCounter = SENTINEL

        assert.equal(await saveSessionState(f.state, f.logger, f.raw), true)
        const afterBytes = await readFile(path, "utf8")
        assert.notEqual(afterBytes, before, "CONTROL: the writer genuinely rewrote the sidecar")
        const rewritten = JSON.parse(afterBytes)
        assert.equal(
            rewritten.session.stats.manageTokenCounter,
            SENTINEL,
            "CONTROL: and the bytes came from the RESTORED state, not from the old file",
        )
        assert.equal(
            rewritten.persistedVersion,
            7,
            "no sidecar-version increment is forced by admitting v6-bound records (§5.5)",
        )
        assert.equal(
            rewritten.graph.records[0].originProof.originBoundFingerprint,
            old.records[0].originProof.originBoundFingerprint,
            "the v6 origin digest is re-persisted verbatim",
        )
        assert.equal(
            rewritten.graph.records[0].recordIntegrityFingerprint,
            old.records[0].recordIntegrityFingerprint,
        )
        assert.equal(rewritten.graph.records.length, 1)

        // ⚠ WHAT THIS LEAF DELIBERATELY DOES NOT ASSERT, and why — a bound on the evidence rather
        // than a gap in it. The restore drops `ordinaryCounterEpoch` and `acceptedReadingBinding`
        // from this sidecar and does not re-emit them. That is NOT a CP-058 transition behaviour,
        // and the one-variable control that established so is worth stating: the identical producer
        // run WITHOUT the overlay — this build writing its own sidecar — restores to exactly the
        // same `epoch=null, binding=false`. The cause is the fixture's transcript, which carries no
        // step-finish part for `validateAcceptedReadingBinding` to accept, and the epoch's
        // restoration is gated behind that binding. Both builds therefore answer identically and
        // nothing here is attributable to the hop. Asserting epoch transfer would have recorded a
        // fixture property as a product finding.
        assert.equal(
            rewritten.session.stats.counterEpoch,
            old.sidecar.session.stats.counterEpoch,
            "the TAGGED statistics epoch is preserved verbatim, which is the continuity §12.1 names",
        )
    })
})
