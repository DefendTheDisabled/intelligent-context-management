import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join, posix } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import { build } from "esbuild"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
} from "../lib/accounting/claude-utok-all-family.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    getSessionFilePath,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import {
    buildOrdinaryCounterEpoch,
    hasLegacyOrdinaryArithmetic,
    LEGACY_STRUCTURE_REVISION,
} from "../lib/state/ordinary-counter-epoch.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import type { OrdinaryBodyCounterDescriptor } from "../lib/accounting/ordinary-body-counter.js"
import type { WithParts } from "../lib/state/types.js"

/**
 * CP-ctx-058 L2b — the three persisted populations CP §5.6 and §12.1 require.
 *
 * L2b moves `claude-opus-5` onto a new profile, and a profile id is embedded in the persisted epoch
 * string. So the question §12.1 has to answer is not "does it still work" but: what EXACTLY happens
 * to a session written by one build and read by the other, in BOTH directions? That is the rollback
 * statement, and it cannot be reasoned from the code alone — the deciding logic lives in a commit
 * this build no longer contains.
 *
 * Populations (i) and (ii) run against this build. Population (iii) runs against the REAL pre-L2
 * reader, bundled from exact Git-object bytes at `54a33bc` — no checkout, no patch, and no copied
 * current module that could quietly become a compatibility shim.
 *
 * Every case carries a control that must reach the OPPOSITE outcome through the same path. A reader
 * that cleared every epoch, or preserved every epoch, would satisfy half of these on its own.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url))

/** The branch base: the last commit before L2b moved selection. */
const PRE_L2_COMMIT = "54a33bc501432fd05e9ce9aa59f51a9639a79545"

const IDENTITY = {
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
}

const noopLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

function counterFor(descriptor: OrdinaryBodyCounterDescriptor) {
    return createOrdinaryBodyCounter(descriptor, (text) => LEGACY_BODY_COUNTER.count(text) + 1)
}

/**
 * A registry over this build's real production descriptors, with test loaders.
 *
 * The descriptors are the real ones, so every epoch string built here is byte-identical to one a
 * production process would write; only the arithmetic behind them is a stand-in.
 */
async function currentRegistry() {
    return createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        synchronousFallback: false,
        profiles: [
            {
                descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                load: async () => counterFor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR),
            },
            {
                descriptor: CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
                load: async () => counterFor(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR),
            },
            {
                descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
                load: async () => counterFor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR),
            },
        ],
    })
}

/**
 * What a PRE-L2 process's registry knew: the retained profile, and nothing else.
 *
 * Hand-built rather than bundled, because the point is the descriptor set a pre-L2 build could
 * resolve — and modelling that is what makes the drop below attributable to the profile move rather
 * than to an empty registry.
 */
function preL2Registry(): any {
    const retained = counterFor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
    const known = [LEGACY_BODY_COUNTER, retained]
    const same = (a: OrdinaryBodyCounterDescriptor, b: OrdinaryBodyCounterDescriptor) =>
        a.profileId === b.profileId &&
        a.algorithmRevision === b.algorithmRevision &&
        a.assetId === b.assetId
    return Object.freeze({
        legacy: LEGACY_BODY_COUNTER,
        resolveDescriptor: (d: OrdinaryBodyCounterDescriptor) =>
            known.find((c) => same(c, d)) ?? null,
        describeDescriptor: (d: OrdinaryBodyCounterDescriptor) =>
            known.find((c) => same(c, d)) ?? null,
        // CP-ctx-058 L4: this fake resolves DESCRIPTORS, not identities — it carries no route
        // table, so no identity qualifies a profile and `null` (the declared legacy fallback) is
        // the truthful answer.
        describeIdentity: () => null,
        resolvePreferred: () => retained,
        isPrepared: () => true,
        prepareFor: async () => null,
        prepareDescriptor: async () => null,
        synchronousFallbacks: () => [],
        selectPreferred: () => ({
            counter: retained,
            admission: "exact",
            basis: "corroborated-model",
            reason: null,
            fallbackCause: null,
            evidenceRef: "test-only",
        }),
    })
}

/** Bundle `lib/state/state.ts` at an exact commit, reading Git-object bytes directly. */
/** The reader at `commit`. F-H also needs the WRITER, so the bundler below takes an entry point. */
async function loadReaderAt(commit: string): Promise<any> {
    return loadModuleAt(commit, "lib/state/state.ts")
}

/** The writer at `commit` — `snapshotPersistedSessionState` / `savePersistedSessionState`. */
async function loadWriterAt(commit: string): Promise<any> {
    return loadModuleAt(commit, "lib/state/persistence.ts")
}

/**
 * The post-management baseline ARMING producer at `commit`.
 *
 * This is the real management-op producer, not a state assignment: every production path that ends
 * a management operation calls it (`hooks.ts:673` autonomous preflight, `execute.ts:808` explicit
 * execute, `sweep.ts:498`). Population (b) needs the OLD one specifically, because its signature
 * carried the twin — `legacyNewTokens` plus a `counterpart` written through `setContextCount` — and
 * whether that twin ever reached disk is exactly what a rollback claim turns on.
 */
async function loadArmerAt(commit: string): Promise<any> {
    return loadModuleAt(commit, "lib/state/post-management-baseline.ts")
}

async function loadModuleAt(commit: string, entry: string): Promise<any> {
    // INSIDE the tree, deliberately. The bundle leaves its third-party imports external, so Node
    // must be able to resolve them by ordinary package lookup — which only works if the emitted
    // module can walk up to the worktree's `node_modules`. A Temp location cannot. `.cache` inside
    // `node_modules` is already outside Git's view, so nothing is added to the tree.
    const cacheRoot = join(ROOT, "node_modules", ".cache", "cp058-populations")
    mkdirSync(cacheRoot, { recursive: true })
    const evidenceRoot = mkdtempSync(join(cacheRoot, "reader-"))
    const outfile = join(evidenceRoot, "reader.mjs")
    const readGit = (path: string) =>
        execFileSync("git", ["show", `${commit}:${path}`], { cwd: ROOT, encoding: "utf8" })
    const exists = (path: string) => {
        try {
            execFileSync("git", ["cat-file", "-e", `${commit}:${path}`], {
                cwd: ROOT,
                stdio: "ignore",
            })
            return true
        } catch {
            return false
        }
    }
    await build({
        entryPoints: [`old:${entry}`],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node24",
        nodePaths: [join(ROOT, "node_modules")],
        logLevel: "silent",
        plugins: [
            {
                name: "exact-git-object-reader",
                setup(esbuild) {
                    esbuild.onResolve({ filter: /^old:/ }, (args) => ({
                        path: args.path.slice("old:".length),
                        namespace: "old",
                    }))
                    esbuild.onResolve({ filter: /.*/, namespace: "old" }, async (args) => {
                        if (!args.path.startsWith(".")) {
                            // EXTERNAL, not bundled. Third-party packages reached from `state.ts` are
                            // CJS (`@anthropic-ai/tokenizer` -> `tiktoken`), and inlining them into an
                            // ESM bundle produces a `require` shim that dies on `require("path")`.
                            // Leaving them external also keeps the evidentiary claim exact rather than
                            // weakening it: ICM's own source still comes from Git-object bytes at the
                            // commit under test, while its dependencies load from the installed tree —
                            // which is the tree that build ran against.
                            return { path: args.path, external: true }
                        }
                        const raw = posix.normalize(
                            posix.join(posix.dirname(args.importer), args.path),
                        )
                        // `lib/` mixes extensionless and ESM `.js` specifiers, and the `.js` form has
                        // no file behind it in the tree — the source is `.ts`. Stripping the extension
                        // is what lets the bundle resolve at all.
                        const base = raw.endsWith(".js") ? raw.slice(0, -3) : raw
                        const candidates = [
                            raw,
                            `${raw}.ts`,
                            `${raw}.json`,
                            `${base}.ts`,
                            `${base}.json`,
                            posix.join(base, "index.ts"),
                        ]
                        const path = candidates.find(exists)
                        if (!path) throw new Error(`Source import not found at ${commit}: ${raw}`)
                        return { path, namespace: "old" }
                    })
                    esbuild.onLoad({ filter: /.*/, namespace: "old" }, (args) => ({
                        contents: readGit(args.path),
                        loader: args.path.endsWith(".json") ? "json" : "ts",
                        resolveDir: ROOT,
                    }))
                },
            },
        ],
    })
    // CP-ctx-068 T22 - later readers (`01ed438`, `b2cd574`) read `qualified-inventory.json` at
    // import time from their own module's directory (`new URL("./qualified-inventory.json",
    // import.meta.url)`). In the shipped build that file sits beside the module; in a bundle the
    // module IS the bundle, so the commit's own inventory bytes are placed beside it. Readers that
    // predate the inventory (`54a33bc`) have no such file and get none.
    const inventory = "lib/accounting/qualified-inventory.json"
    if (exists(inventory))
        writeFileSync(join(evidenceRoot, "qualified-inventory.json"), readGit(inventory))
    return import(`${pathToFileURL(outfile).href}?commit=${commit}&entry=${entry}`)
}

/** Write a sidecar whose accepted epoch is built over `descriptor`, with tagged stats. */
async function writeSession(descriptor: OrdinaryBodyCounterDescriptor, registry: any) {
    const state = createSessionState(registry)
    state.sessionId = `ses_cp058_pop_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    // These are historical L2b/retained populations, not freshly priced CP065 amounts.
    const epoch = buildOrdinaryCounterEpoch(
        IDENTITY,
        counterFor(descriptor),
        LEGACY_STRUCTURE_REVISION,
    )!
    state.ordinaryCounterEpoch = epoch
    state.ordinaryReadingIdentity = IDENTITY
    state.acceptedReadingBinding = {
        sessionId: state.sessionId,
        reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
        identity: IDENTITY,
    } as any
    state.stats = {
        manageTokenCounter: 11,
        totalManageTokens: 222,
        counterEpoch: epoch,
        epochTotals: { [epoch]: { manageTokenCounter: 11, totalManageTokens: 222 } },
    } as any
    await savePersistedSessionState(
        state.sessionId,
        snapshotPersistedSessionState(state),
        noopLogger,
        { raw: [] },
    )
    return { sessionId: state.sessionId, epoch }
}

/** An assistant message, so `findLastAssistantMessage` has an anchor to arm a baseline against. */
function assistantMessage(id: string, created: number, body: string): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            time: { created },
            agent: "test",
            providerID: "test",
            modelID: "test",
            model: { providerID: "test", modelID: "test" },
        },
        parts: [{ id: `${id}-t`, type: "text", text: body }],
    } as unknown as WithParts
}

/**
 * A session carrying an epoch, tagged stats, an accepted binding AND a LIVE armed
 * post-management baseline — armed through the real producer, never assigned by hand.
 *
 * The armed baseline is what makes population (a)'s omission claim mean anything. A state with no
 * baseline would produce a sidecar without one for the trivial reason, and the assertion would pass
 * while testing nothing — the degenerate reading §7.52's fixture traps exist to prevent.
 */
async function buildArmedState(descriptor: OrdinaryBodyCounterDescriptor | null, registry: any) {
    const state: any = createSessionState(registry)
    state.sessionId = `ses_cp058_l6c_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    // `null` descriptor means the LEGACY route: the epoch is built over the Claude-2 counter, which
    // is exactly what `hasLegacyOrdinaryArithmetic` recognises.
    const counter = descriptor === null ? LEGACY_BODY_COUNTER : counterFor(descriptor)
    const epoch = buildOrdinaryCounterEpoch(IDENTITY, counter, LEGACY_STRUCTURE_REVISION)!
    state.ordinaryCounterEpoch = epoch
    state.ordinaryReadingIdentity = IDENTITY
    state.acceptedReadingBinding = {
        sessionId: state.sessionId,
        reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
        identity: IDENTITY,
    }
    // ⚠ THE TAGGED MAP IS MODERN-ONLY, AND THAT IS A PRODUCTION RULE RATHER THAN A FIXTURE
    // CONVENIENCE. `snapshotPersistedSessionState` adds `stats.counterEpoch`'s entry to
    // `epochTotals` only when that epoch is valid AND NOT legacy (`persistence.ts:509-518`), and
    // `assertValidOrdinaryEpochTotals` REFUSES a legacy key outright — the writer declined this
    // fixture's first version with "stats.epochTotals key is not a canonical modern epoch". A
    // legacy-arithmetic session therefore carries its totals in the untagged scalars and no tagged
    // map at all, so modelling one with a legacy-keyed map would have tested a state production
    // cannot produce.
    state.stats = hasLegacyOrdinaryArithmetic(epoch)
        ? { manageTokenCounter: 11, totalManageTokens: 222, counterEpoch: epoch }
        : {
              manageTokenCounter: 11,
              totalManageTokens: 222,
              counterEpoch: epoch,
              epochTotals: { [epoch]: { manageTokenCounter: 11, totalManageTokens: 222 } },
          }
    const messages = [assistantMessage("a1", 100, "anchor body")]
    armPostManagementBaseline(state, messages, 12_345, 50)
    return { state, epoch, messages }
}

/**
 * Every key PATH in a snapshot, so two writers' persisted SHAPES can be compared directly.
 *
 * Objects whose keys are DATA rather than schema are recorded as a path and not descended into —
 * `epochTotals` is keyed by epoch string and the withheld maps by call/region id, so descending
 * would report a difference whenever the two runs held different ids and the instrument would
 * answer a question about the fixture instead of about the schema. Declared explicitly rather than
 * guessed by shape, so an auditor can see exactly what the comparison does and does not cover.
 */
const DYNAMIC_KEYED_PATHS = new Set([
    "session.stats.epochTotals",
    "session.overflowWithheldOutputs",
    "session.overflowWithheldRegions",
    "graph",
    "outputRepresentationAuthority",
])

function keyPaths(value: unknown, prefix = "", out: string[] = []): string[] {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return out
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const path = prefix ? `${prefix}.${key}` : key
        out.push(path)
        if (!DYNAMIC_KEYED_PATHS.has(path)) {
            keyPaths((value as Record<string, unknown>)[key], path, out)
        }
    }
    return out
}

/**
 * This build's writer, in the same shape `loadWriterAt` returns for an old one.
 *
 * Named so both sides of every comparison below are reached the same way: a writer is an argument,
 * never an ambient import on one side and a bundle on the other.
 */
const THIS_BUILD_WRITER = { savePersistedSessionState, snapshotPersistedSessionState }

/**
 * Save through a given writer module and return BOTH the parsed sidecar and its raw bytes.
 *
 * ⚠ THE SAVE'S OWN RETURN IS ASSERTED. `savePersistedSessionState` answers a boolean and REFUSES on
 * a candidate it cannot publish; ignoring that turns a refusal into an ENOENT at the read below,
 * which reads as a missing file rather than as a writer that declined. The first version of this
 * helper did exactly that, and the resulting error named `readFileSync` instead of the refusal.
 *
 * `raw` is threaded rather than defaulted to `[]` for the same reason: a candidate carrying a
 * baseline anchored to a message the writer is not given cannot validate.
 */
async function saveAndRead(writer: any, sessionId: string, state: any, raw: readonly WithParts[]) {
    // The writer reports WHY it declined to `logger.error` and then answers `false`. Under a noop
    // logger that cause is destroyed, and the refusal arrives as a missing file — so this helper
    // captures it and puts it in the premise's own message.
    const errors: string[] = []
    const capturing: any = {
        debug() {},
        info() {},
        warn() {},
        error(message: string, detail?: unknown) {
            errors.push(`${message}: ${detail === undefined ? "" : JSON.stringify(detail)}`)
        },
        forSession() {
            return this
        },
    }
    const saved = await writer.savePersistedSessionState(
        sessionId,
        writer.snapshotPersistedSessionState(state),
        capturing,
        { raw },
    )
    assert.equal(
        saved,
        true,
        `PREMISE: the writer published the sidecar for ${sessionId} — writer reported: ${
            errors.join(" | ") || "(nothing)"
        }`,
    )
    const text = readFileSync(getSessionFilePath(sessionId), "utf8")
    return { raw: text, parsed: JSON.parse(text) as any }
}

describe("CP-ctx-058 L2b — persisted populations (CP 5.6 / 12.1)", () => {
    it("(i) PRE-L2 writer -> L2b reader: the retained profile carries the epoch forward", async () => {
        const registry = await currentRegistry()
        // A pre-L2 build wrote its epoch over the RETAINED profile, because that is what
        // `claude-opus-5` selected then.
        const written = await writeSession(SELECTED_CTOK_V5_OPUS_DESCRIPTOR, registry)

        const restored = createSessionState(registry)
        restored.sessionId = written.sessionId
        const decoded = await restoreFromPersistence(restored, written.sessionId, noopLogger, [])
        assert.ok(decoded, "this build must admit a pre-L2 sidecar")

        // THE WHOLE REASON THE RETAINED PROFILE STAYS REGISTERED. Drop it and this is null.
        assert.equal(restored.ordinaryCounterEpoch, written.epoch)
        assert.equal(restored.stats.manageTokenCounter, 11)
        assert.equal(restored.stats.totalManageTokens, 222)
        assert.equal(restored.acceptedReadingBinding?.identity.apiModelId, "claude-opus-5")

        // Modern numeric HOLD remains absent after restart: a resumed epoch restores tagged STATS,
        // never a live post-management baseline.
        assert.equal(restored.contextAwareness.postManagementBaseline, null)

        // CONTROL, SAME PATH: an epoch over a profile this build does not register is cleared. So
        // the restoration above is the retained REGISTRATION doing work, not a reader that keeps
        // whatever it is handed.
        const alien = await writeSession(
            { profileId: "notRegistered", algorithmRevision: "x", assetId: "y" },
            registry,
        )
        const alienState = createSessionState(registry)
        alienState.sessionId = alien.sessionId
        await restoreFromPersistence(alienState, alien.sessionId, noopLogger, [])
        assert.equal(alienState.ordinaryCounterEpoch, null)
    })

    it("(ii) L2b writer -> L2b reader: the new profile's epoch restores with its tagged stats", async () => {
        const registry = await currentRegistry()
        const written = await writeSession(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, registry)

        const restored = createSessionState(registry)
        restored.sessionId = written.sessionId
        const decoded = await restoreFromPersistence(restored, written.sessionId, noopLogger, [])
        assert.ok(decoded)
        assert.equal(restored.ordinaryCounterEpoch, written.epoch)
        assert.match(String(restored.ordinaryCounterEpoch), /claudeUtokV5Opus/)
        assert.equal(restored.stats.manageTokenCounter, 11)
        assert.equal(restored.stats.totalManageTokens, 222)

        // The Sonnet facade round-trips on the same terms — it is a first-class persisted profile,
        // not a selection-time alias of Opus.
        const sonnet = await writeSession(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR, registry)
        const sonnetState = createSessionState(registry)
        sonnetState.sessionId = sonnet.sessionId
        await restoreFromPersistence(sonnetState, sonnet.sessionId, noopLogger, [])
        assert.equal(sonnetState.ordinaryCounterEpoch, sonnet.epoch)
        assert.match(String(sonnetState.ordinaryCounterEpoch), /claudeUtokV5Sonnet/)
        assert.notEqual(sonnetState.ordinaryCounterEpoch, written.epoch)
    })

    it("(iii) L2b writer -> the ACTUAL pre-L2 reader: drops numeric continuity, preserves identity and stats", async () => {
        const registry = await currentRegistry()
        const written = await writeSession(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, registry)

        const oldReader = await loadReaderAt(PRE_L2_COMMIT)
        const restored = oldReader.createSessionState(preL2Registry())
        restored.sessionId = written.sessionId
        const decoded = await oldReader.restoreFromPersistence(
            restored,
            written.sessionId,
            noopLogger,
            [],
        )

        // REFUSES NOTHING. The sidecar is admitted and the session resumes; a rollback does not
        // strand the session or lose it.
        assert.ok(decoded, "the pre-L2 reader must still admit an L2b sidecar")

        // DROPS the active epoch, because `claudeUtokV5Opus` cannot resolve in a registry that
        // never registered it. `state.ts:508` at this commit sets the epoch to null unless the
        // RESTORED counter reproduces the persisted string exactly.
        assert.equal(restored.ordinaryCounterEpoch, null)

        // PRESERVES identity evidence, which is independent of arithmetic availability, and
        // preserves the tagged totals verbatim so a roll-forward can resume them.
        assert.equal(restored.acceptedReadingBinding?.identity.apiModelId, "claude-opus-5")
        assert.deepEqual(restored.stats.epochTotals?.[written.epoch], {
            manageTokenCounter: 11,
            totalManageTokens: 222,
        })

        // MEASURED, AND IT CORRECTS THE OBVIOUS PREDICTION. One expects the live counters to fall
        // back to the untagged persisted pair, i.e. 11/222. They come back ZERO — because the
        // writer never persisted a non-zero untagged pair in the first place: under a modern epoch
        // it zeroes the top-level scalars and carries the real totals ONLY in `epochTotals`, keyed
        // by the epoch string. So a rollback resets the live counter rather than resuming it under
        // arithmetic that did not produce it.
        //
        // WHAT THIS DOES AND DOES NOT ESTABLISH — corrected after Astra's post-L2 audit. It shows
        // the old reader ADMITS the sidecar and PRESERVES the tagged pair. It says nothing about
        // what happens once the old build SAVES, and I previously read "costs no data" off it,
        // which was wrong: this is a read, and the loss is a write. The F-H test below drives the
        // full read -> write -> read cycle and measures it.
        assert.equal(restored.stats.manageTokenCounter, 0)
        assert.equal(restored.stats.totalManageTokens, 0)

        // THE CONTROL, AND IT IS WHAT MAKES THE DROP MEAN ANYTHING. The same reader, the same
        // registry, the same path — an epoch over the RETAINED profile restores. Without this, a
        // reader that cleared every epoch would have passed every assertion above.
        const retained = await writeSession(SELECTED_CTOK_V5_OPUS_DESCRIPTOR, registry)
        const control = oldReader.createSessionState(preL2Registry())
        control.sessionId = retained.sessionId
        await oldReader.restoreFromPersistence(control, retained.sessionId, noopLogger, [])
        assert.equal(control.ordinaryCounterEpoch, retained.epoch)
        assert.notEqual(control.ordinaryCounterEpoch, restored.ordinaryCounterEpoch)
    })

    it("F-H: read -> write -> read — the old build's next SAVE is what costs the epoch statistics", async () => {
        // Astra's post-L2 finding, and it corrects how I read population (iii). (iii) shows the
        // old reader ADMITS the sidecar and preserves the tagged totals — but that is a READ, and
        // the loss is a WRITE. The restored state carries LIVE ZEROS under a RETAINED
        // `stats.counterEpoch`, and the writer keys `epochTotals` off exactly that field, so the
        // next ordinary save writes 0/0 over the preserved 11/222 and persists a null epoch;
        // afterwards the reading binding no longer validates against it.
        //
        // Mechanism, source-verified at `39822c5`: `state.ts` retains `stats.counterEpoch` while
        // returning zero live counters when the descriptor is unavailable, and `persistence.ts`
        // then flushes those zeros under that same key — its modern-epoch guard passes because a
        // CP-058 epoch string IS modern. The writer is unchanged from `54a33bc`, so this is the
        // old build behaving exactly as it always did.
        const registry = await currentRegistry()
        const oldReader = await loadReaderAt(PRE_L2_COMMIT)
        const oldWriter = await loadWriterAt(PRE_L2_COMMIT)
        const written = await writeSession(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, registry)

        // 1. READ with the old build — population (iii), restated as this test's premise.
        const rolledBack = oldReader.createSessionState(preL2Registry())
        rolledBack.sessionId = written.sessionId
        await oldReader.restoreFromPersistence(rolledBack, written.sessionId, noopLogger, [])
        assert.equal(rolledBack.ordinaryCounterEpoch, null)
        assert.deepEqual(rolledBack.stats.epochTotals?.[written.epoch], {
            manageTokenCounter: 11,
            totalManageTokens: 222,
        })

        // 2. WRITE with the old build. An ordinary save, nothing exotic — which is the point.
        await oldWriter.savePersistedSessionState(
            written.sessionId,
            oldWriter.snapshotPersistedSessionState(rolledBack),
            noopLogger,
            { raw: [] },
        )

        // 3. READ AGAIN with the current build. THE LOSS IS HERE.
        const rolledForward = createSessionState(registry)
        rolledForward.sessionId = written.sessionId
        await restoreFromPersistence(rolledForward, written.sessionId, noopLogger, [])
        assert.deepEqual(rolledForward.stats.epochTotals?.[written.epoch], {
            manageTokenCounter: 0,
            totalManageTokens: 0,
        })
        assert.equal(rolledForward.ordinaryCounterEpoch, null)
        assert.equal(rolledForward.acceptedReadingBinding, null)
    })

    it("CONTROL: the identical cycle over the RETAINED profile keeps its statistics", async () => {
        // The same three steps through the same two builds, with one difference: an epoch the old
        // build CAN resolve. It restores, so the live counters are real rather than zero and the
        // save writes them back intact. Without this, the loss above could be blamed on
        // round-tripping between builds; with it, the cause is specifically a descriptor the old
        // build cannot resolve.
        const registry = await currentRegistry()
        const oldReader = await loadReaderAt(PRE_L2_COMMIT)
        const oldWriter = await loadWriterAt(PRE_L2_COMMIT)
        const written = await writeSession(SELECTED_CTOK_V5_OPUS_DESCRIPTOR, registry)

        const rolledBack = oldReader.createSessionState(preL2Registry())
        rolledBack.sessionId = written.sessionId
        await oldReader.restoreFromPersistence(rolledBack, written.sessionId, noopLogger, [])
        assert.equal(rolledBack.ordinaryCounterEpoch, written.epoch)

        await oldWriter.savePersistedSessionState(
            written.sessionId,
            oldWriter.snapshotPersistedSessionState(rolledBack),
            noopLogger,
            { raw: [] },
        )

        const rolledForward = createSessionState(registry)
        rolledForward.sessionId = written.sessionId
        await restoreFromPersistence(rolledForward, written.sessionId, noopLogger, [])
        assert.deepEqual(rolledForward.stats.epochTotals?.[written.epoch], {
            manageTokenCounter: 11,
            totalManageTokens: 222,
        })
        assert.equal(rolledForward.ordinaryCounterEpoch, written.epoch)
    })
})

/**
 * CP-ctx-058 L6c — CP §5.6's populations, driven through REAL writers and REAL readers.
 *
 * §12.1 is explicit about the standard: "Exercise real writer output rather than a hand-authored
 * idealized state, and make no pointer-only rollback claim beyond the measured pair." So every case
 * below obtains its sidecar by SAVING through an actual writer module — this build's, or the
 * pre-CP-058 one bundled from Git-object bytes — and never by assembling a persisted object.
 *
 * ⚠ THE PREVIOUS READER/WRITER IS THE `54a33bc` BUNDLE, AND THAT WAS MEASURED, NOT ASSUMED.
 * `git diff 54a33bc..636ae06 -- lib/state/persistence.ts lib/state/migration.ts lib/state/state.ts
 * lib/fork.ts` is EMPTY, so the live CP-061/060 field branch (`636ae06`) — the actual rollback
 * target — does not move any of the four surfaces these populations exercise. Both refs were
 * confirmed to resolve first, because a mistyped ref produces an empty diff too and the two cases
 * must not be confused; and the same command over `lib/` as a whole returns a large diff, which is
 * the positive control showing the instrument can report a difference across that pair at all.
 */
describe("CP-ctx-058 L6c — §5.6 populations, real writers and real readers", () => {
    it("(a) MODERN session: the real writer omits the LIVE HOLD, and adds no key the pre-CP-058 writer would not have written", async () => {
        // FIXTURE MODEL: a modern-epoch session with tagged stats, an accepted reading binding and
        // a post-management baseline that is LIVE ON THE STATE — §5.6 row 3's "modern persisted
        // HOLD does not exist as numeric continuity", measured at the write rather than inferred
        // from a reader that found nothing.
        const registry = await currentRegistry()
        const oldWriter = await loadWriterAt(PRE_L2_COMMIT)

        const modern = await buildArmedState(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, registry)
        // ⚠ THE PREMISE THAT STOPS THE ABSENCE BELOW FROM BEING VACUOUS. A state that never armed a
        // baseline would produce a sidecar without one for a reason that has nothing to do with the
        // rule under test, and every assertion would still pass.
        assert.equal(
            modern.state.contextAwareness.postManagementBaseline?.active,
            true,
            "PREMISE: a post-management baseline is LIVE on the state being written",
        )
        assert.equal(
            hasLegacyOrdinaryArithmetic(modern.epoch),
            false,
            "PREMISE: this session's epoch is MODERN arithmetic, which is what gates the omission",
        )

        // CP-ctx-068 R2 INVERTS THIS POPULATION. The `!modernArithmetic` gate is retired: the hold
        // and the EFFECTIVE anchor are saved on every currency route. An in-process anchor with a
        // coherent, non-round counter (12,345 - 5,345 = 7,000) makes the anchor's presence and
        // value checkable; before R2 the same state saved neither.
        modern.state.accumulationAnchor = 3_210
        modern.state.accumulationCounter = 5_345
        const modernSidecar = await saveAndRead(
            THIS_BUILD_WRITER,
            modern.state.sessionId,
            modern.state,
            modern.messages,
        )

        // THE CLAIM, MADE ON THE BYTES. Asserted as raw text as well as parsed structure on
        // purpose: the first version of this measurement read `snapshot.contextAwareness` when the
        // field actually lives at `snapshot.session.contextAwareness`, and reported a confident
        // ABSENT for both regimes. A wrong-nesting read and a genuine presence are distinguished in
        // the bytes as well as the parse.
        assert.ok(
            modernSidecar.raw.includes("postManagementBaseline"),
            "CP-ctx-068 R2: the modern sidecar's BYTES now carry the live post-management baseline",
        )
        assert.equal(
            modernSidecar.parsed.session.contextAwareness.postManagementBaseline.baselineCount,
            12_345,
        )
        assert.equal(
            modernSidecar.parsed.session.accumulationAnchor,
            7_000,
            "CP-ctx-068 R2: the EFFECTIVE anchor (lastTokenCount - accumulationCounter), not the raw 3,210",
        )
        assert.ok(Number.isSafeInteger(modernSidecar.parsed.session.accumulationAnchor))

        // ⚠ THE CONTROL, THROUGH THE IDENTICAL PATH, and it is what gives the absence its meaning.
        // One variable changes — the epoch's arithmetic — and the same producer, the same writer and
        // the same byte check must now report PRESENCE. Without it, a writer that persisted no
        // baseline under any circumstances would satisfy everything above.
        const legacy = await buildArmedState(null, registry)
        assert.equal(
            hasLegacyOrdinaryArithmetic(legacy.epoch),
            true,
            "PREMISE: the control's epoch IS legacy arithmetic",
        )
        const legacySidecar = await saveAndRead(
            THIS_BUILD_WRITER,
            legacy.state.sessionId,
            legacy.state,
            legacy.messages,
        )
        assert.ok(
            legacySidecar.raw.includes("postManagementBaseline"),
            "CONTROL: a LEGACY-arithmetic session's baseline IS persisted — the instrument reports presence",
        )
        assert.equal(
            legacySidecar.parsed.session.contextAwareness.postManagementBaseline.baselineCount,
            12_345,
        )

        // §5.5 — "Persisted fields retained ... No sidecar-version increment is forced." Measured as
        // a SHAPE comparison against a sidecar the pre-CP-058 writer actually wrote, in BOTH
        // arithmetic regimes, because a schema difference that appears only under one of them would
        // be invisible to a single-regime check.
        for (const [label, built] of [
            ["modern", modern],
            ["legacy", legacy],
        ] as const) {
            const oldSidecar = await saveAndRead(
                oldWriter,
                `${built.state.sessionId}_old`,
                built.state,
                built.messages,
            )
            const newSidecar = await saveAndRead(
                THIS_BUILD_WRITER,
                `${built.state.sessionId}_new`,
                built.state,
                built.messages,
            )
            const oldKeys = keyPaths(oldSidecar.parsed)
            const newKeys = keyPaths(newSidecar.parsed)
            assert.ok(
                oldKeys.length > 10,
                `PREMISE (${label}): the key walk actually reached a shape`,
            )
            // CP-ctx-068 R2: on the MODERN route this build now also writes the hold and the
            // anchor - keys the old writer already wrote on the legacy route, inside the same
            // closed v7 codec. Nothing else is new, and the legacy route gains nothing.
            const r2Keys =
                label === "modern"
                    ? [
                          "session.accumulationAnchor",
                          "session.contextAwareness.postManagementBaseline",
                          "session.contextAwareness.postManagementBaseline.active",
                          "session.contextAwareness.postManagementBaseline.anchorCreatedAt",
                          "session.contextAwareness.postManagementBaseline.anchorMessageId",
                          "session.contextAwareness.postManagementBaseline.baselineCount",
                          "session.contextAwareness.postManagementBaseline.baselineUsagePct",
                          "session.contextAwareness.postManagementBaseline.overflowReasoningCarry",
                      ]
                    : []
            assert.deepEqual(
                newKeys.filter((k) => !oldKeys.includes(k)).sort(),
                r2Keys,
                `${label}: this build writes no key the pre-CP-058 writer would not have written, beyond R2's modern hold and anchor`,
            )
            assert.deepEqual(
                oldKeys.filter((k) => !newKeys.includes(k)),
                [],
                `${label}: CP-058 drops no key the pre-CP-058 writer wrote`,
            )
            assert.equal(
                newSidecar.parsed.persistedVersion,
                oldSidecar.parsed.persistedVersion,
                `${label}: no sidecar-version increment is forced (§5.5)`,
            )
        }
    })

    it("(b) LEGACY persisted HOLD: the REAL pre-CP-058 writer's baseline and carry survive into this build's reader, and re-persist byte-identically", async () => {
        // CP §5.6 row 1 / CP §11's "Legacy persisted HOLD survives truthful transition", whose
        // required evidence is an "actual old-writer/new-reader round trip, carry and fresh-reading
        // release". §12.1 names it one of exactly two cases STILL OWED at release. So the sidecar
        // here is produced by the `54a33bc` WRITER over a state the `54a33bc` ARMING PRODUCER
        // armed — not by this build writing a shape it imagines the old one wrote.
        //
        // ⚠ THE ROUTE, NAMED, AND WHY IT IS LEGACY AT `54a33bc`. The route is "no accepted epoch".
        // At that commit `activeOrdinaryCounter` returns `state.ordinaryCounters.legacy` ITSELF
        // when `ordinaryCounterEpoch === null` (this build wraps it in `sessionBoundCounter`, which
        // is why the sentinel compares `profileId` rather than identity). The old arming producer's
        // own first statement is `if (active !== state.ordinaryCounters.legacy && legacyNewTokens
        // === undefined) throw new Error("Modern management baseline requires an independent
        // legacy-path count")`. So the OLD BUILD ITSELF classifies this route as legacy, by a guard
        // that passes here and — measured in the control below — REFUSES the modern route through
        // the identical call. That is stronger than a fixture flag asserting the same thing.
        const registry = await currentRegistry()
        const oldState = await loadReaderAt(PRE_L2_COMMIT)
        const oldArmer = await loadArmerAt(PRE_L2_COMMIT)
        const oldWriter = await loadWriterAt(PRE_L2_COMMIT)

        const BASELINE = 12_345
        const PCT = 50
        const CARRY = 777
        const ANCHOR_AT = 8_100

        const sessionId = `ses_cp058_l6c_b_${Math.random().toString(36).slice(2)}`
        const messages = [assistantMessage("a1", 100, "anchor body")]
        const legacy: any = oldState.createSessionState(preL2Registry())
        legacy.sessionId = sessionId
        legacy.modelContextLimit = 1_000_000
        legacy.contextAwareness.usableCapacity = 1_000_000
        // R_prev, distinctive so the carry can be traced rather than matched by coincidence. The
        // old producer captures it FROM the live carry onto the baseline, which is the only
        // provenance R_prev has across a restart (`state.ts:638-646`).
        legacy.contextAwareness.overflowReasoningCarry = CARRY
        // The accumulation anchor rides the SAME `!modernArithmetic` gate as the baseline
        // (`persistence.ts:570` and `:596`), so carrying one field under that gate and not the
        // other would leave half the rule unmeasured.
        legacy.accumulationAnchor = ANCHOR_AT
        assert.equal(
            legacy.ordinaryCounterEpoch,
            null,
            "PREMISE: no accepted epoch — this IS the genuine legacy route",
        )
        oldArmer.armPostManagementBaseline(legacy, messages, BASELINE, PCT)
        assert.equal(
            legacy.contextAwareness.postManagementBaseline?.active,
            true,
            "PREMISE: the OLD arming producer armed a live baseline on the legacy route",
        )
        // ⚠ MEASURED, AND IT IS THE FINDING THIS LEAF CONTRIBUTES TO §12.1. The twin was LIVE on
        // the old state — `setContextCount` wrote `ordinaryCounterpart` with a paired legacy count
        // and a `{kind:"set"}` baseline. Whether it also reached DISK decides whether retiring it
        // can strand a field sidecar, and the bytes below answer that.
        assert.ok(
            legacy.ordinaryCounterpart?.baseline,
            "PREMISE: the retired twin was genuinely live on the old build's state",
        )

        const oldSidecar = await saveAndRead(oldWriter, sessionId, legacy, messages)
        assert.ok(
            oldSidecar.raw.includes("postManagementBaseline"),
            "the OLD writer persists a legacy HOLD — the population exists on disk at all",
        )
        assert.equal(
            oldSidecar.parsed.session.contextAwareness.postManagementBaseline.baselineCount,
            BASELINE,
        )
        assert.equal(
            oldSidecar.parsed.session.contextAwareness.postManagementBaseline
                .overflowReasoningCarry,
            CARRY,
        )
        // The accumulation anchor rides the SAME `!modernArithmetic` WRITE gate as the baseline
        // (`persistence.ts:570` and `:596`), so the old writer emits both. Whether the READER
        // treats them alike is a separate question, and the measurement below answers it NO.
        assert.equal(oldSidecar.parsed.session.accumulationAnchor, ANCHOR_AT)
        // ⚠ THE TWIN NEVER REACHED DISK. Asserted on the raw bytes, and the premise above is what
        // makes it mean something: the counterpart was live on the state the writer was handed and
        // is absent from the bytes the writer produced. So §5.5's removal of `ordinaryCounterpart`
        // cannot orphan a persisted field — there is no persisted field. Note the direction of the
        // evidence: this is measured from the OLD writer, so it is a fact about what the field
        // population actually contains, not a property this build arranged.
        assert.ok(
            !oldSidecar.raw.includes("ordinaryCounterpart"),
            "the old writer never persisted the twin, so retiring it strands nothing on disk",
        )
        // Production rule, restated as an assertion rather than trusted: `epochTotals` is only ever
        // keyed by a NON-legacy epoch (`persistence.ts:509-518`), so a legacy session carries its
        // totals in the untagged scalars and no tagged map at all.
        assert.equal(oldSidecar.parsed.session.stats.epochTotals, undefined)

        // ── THIS BUILD'S READER ────────────────────────────────────────────────────────────────
        const restored: any = createSessionState(registry)
        restored.sessionId = sessionId
        const decoded = await restoreFromPersistence(restored, sessionId, noopLogger, messages)
        assert.ok(decoded, "this build must admit a pre-CP-058 legacy-HOLD sidecar")
        // ADMISSION — `mayRestoreBaseline`'s second disjunct (`state.ts:577-581`): no persisted
        // binding and no persisted epoch. `di` breaks this.
        assert.equal(restored.contextAwareness.postManagementBaseline?.active, true)
        assert.equal(restored.contextAwareness.postManagementBaseline?.baselineCount, BASELINE)
        assert.equal(restored.contextAwareness.postManagementBaseline?.anchorMessageId, "a1")
        // CARRY — admitted onto the baseline AND seeded live, which is the pair that rehydrates
        // `lastTokenCount + carry = overflow base`. A restore that kept one and dropped the other
        // would under-project by R_prev on the first held request.
        assert.equal(
            restored.contextAwareness.postManagementBaseline?.overflowReasoningCarry,
            CARRY,
        )
        assert.equal(restored.contextAwareness.overflowReasoningCarry, CARRY)
        // ⚠ MEASURED, AND IT CORRECTS THE OBVIOUS PREDICTION — the two fields ride the same WRITE
        // gate and DIFFERENT READ gates, so "persisted together" does not mean "restored together".
        //
        // The baseline's admission is `mayRestoreBaseline` (`state.ts:577-581`), whose second
        // disjunct is satisfied by exactly this sidecar: no persisted binding and no persisted
        // epoch. The anchor's is `state.ts:745-748` — `boundCurrentArithmetic &&
        // hasLegacyOrdinaryArithmetic(state.ordinaryCounterEpoch) && persisted.accumulationAnchor
        // != null` — and a no-binding/no-epoch legacy sidecar can satisfy NEITHER of the first two:
        // `boundCurrentArithmetic` is `bindingArithmeticMatches`, false with no binding to match,
        // and the restored epoch is `null`. So the `else` branch at `:752-757` takes it: the anchor
        // is DROPPED, the counter is zeroed, and a reset is flagged, on the stated ground that "an
        // old-v6 anchor has no proved currency. Preserve no numeric derivation from it."
        //
        // This is DELIBERATE, not a transition defect: the drop is conservative (the counter
        // re-seeds at session start) and it predates CP-058. Recorded here because §5.6 row 1 asks
        // what the new reader preserves, drops or refuses, and the honest answer for this
        // population is "preserves the baseline and its carry; drops the anchor, with a flag".
        assert.equal(
            restored.accumulationAnchor,
            undefined,
            "the anchor is NOT restored alongside the baseline — its own currency gate refuses it",
        )
        assert.equal(restored.accumulationAnchorNeedsReset, true)
        assert.equal(restored.accumulationCounter, 0)
        // The restore's own `setContextCount` gives the rehydrated §5.2 row-4 HOLD its lineage.
        assert.equal(restored.contextAwareness.lastTokenCount, BASELINE)
        assert.equal(restored.contextAwareness.lastTokenCountProvenance, "derived")

        // ── RE-PERSIST, BYTE-EQUAL ─────────────────────────────────────────────────────────────
        // A held scalar with legacy provenance cannot be recomputed: there is no arithmetic this
        // build could re-derive it from. So the only safe behaviours are to carry it unchanged or
        // to drop it, and dropping it is `dj`. `JSON.stringify` rather than `deepEqual` because
        // key ORDER is part of the claim — a re-emitted object with the same members in a different
        // order is not the same bytes, and this population's whole risk is byte-level drift.
        const rePersisted = await saveAndRead(THIS_BUILD_WRITER, sessionId, restored, messages)
        assert.equal(
            JSON.stringify(rePersisted.parsed.session.contextAwareness.postManagementBaseline),
            JSON.stringify(oldSidecar.parsed.session.contextAwareness.postManagementBaseline),
            "this build re-persists the admitted legacy baseline byte-identically",
        )
        // …and the dropped anchor's consequence, carried through to the bytes rather than left at
        // the state: having refused to restore it, this build cannot re-emit it, so one
        // old-build → new-build resume RETIRES the persisted anchor. Bounded and conservative (the
        // counter re-seeds from the next session-start anchor), and stated here because it is a
        // real, measured difference between what the old sidecar held and what the next save holds.
        assert.equal(rePersisted.parsed.session.accumulationAnchor, undefined)

        // ── CONTROL, THROUGH THE IDENTICAL PATH, ONE VARIABLE CHANGED ──────────────────────────
        // The variable is the epoch's ARITHMETIC. Everything else — the old state module, the old
        // arming producer, the old writer, the anchor, the counts — is held fixed. It must reach
        // the OPPOSITE outcome twice: the old producer refuses, and the old writer omits.
        const modern: any = oldState.createSessionState(preL2Registry())
        modern.sessionId = `${sessionId}_modern`
        modern.modelContextLimit = 1_000_000
        modern.contextAwareness.usableCapacity = 1_000_000
        modern.contextAwareness.overflowReasoningCarry = CARRY
        modern.accumulationAnchor = ANCHOR_AT
        // The retained profile: modern arithmetic that a PRE-L2 registry can still resolve, so the
        // control turns on the arithmetic and not on an unresolvable descriptor.
        modern.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(
            IDENTITY,
            counterFor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR),
            LEGACY_STRUCTURE_REVISION,
        )!
        assert.equal(
            hasLegacyOrdinaryArithmetic(modern.ordinaryCounterEpoch),
            false,
            "PREMISE: the control's epoch is MODERN arithmetic",
        )
        // THE OLD BUILD'S OWN CLASSIFICATION, firing in the opposite direction on the same call.
        assert.throws(
            () => oldArmer.armPostManagementBaseline(modern, messages, BASELINE, PCT),
            /independent legacy-path count/,
            "the OLD producer refuses to arm a modern baseline without the twin's paired count",
        )
        // Supply it exactly as the old build did, so the control reaches a genuinely armed state
        // rather than failing earlier for a different reason.
        oldArmer.armPostManagementBaseline(modern, messages, BASELINE, PCT, BASELINE - 300)
        assert.equal(
            modern.contextAwareness.postManagementBaseline?.active,
            true,
            "PREMISE: the control's baseline IS live on the state the writer is handed",
        )
        const modernSidecar = await saveAndRead(oldWriter, modern.sessionId, modern, messages)
        assert.ok(
            !modernSidecar.raw.includes("postManagementBaseline"),
            "CONTROL: the OLD writer's own `!modernArithmetic` gate omits a modern baseline — there was never a modern persisted HOLD to preserve",
        )
        assert.equal(modernSidecar.parsed.session.accumulationAnchor, undefined)
        const modernRestored: any = createSessionState(registry)
        modernRestored.sessionId = modern.sessionId
        await restoreFromPersistence(modernRestored, modern.sessionId, noopLogger, messages)
        assert.equal(
            modernRestored.contextAwareness.postManagementBaseline,
            null,
            "CONTROL: and this build's reader therefore restores no baseline — the instrument reports absence too",
        )
    })
})

/**
 * CP-ctx-068 §6 T22 - the rollback readers over a sidecar R2 now writes.
 *
 * R2 saves a modern session's effective accumulation anchor and its active hold. Both keys already
 * sit in the closed v7 codec, so a rollback build must ADMIT the file rather than refuse it as
 * unknown - that is the load-bearing compatibility claim, and it can only be measured against the
 * real old readers. `01ed438` (Part A's first rollback point; `149f6fa` is source-identical for this
 * path) and `b2cd574` (canonical) are bundled from exact Git-object bytes. Each must admit the file,
 * clear the modern anchor (re-arming its capture) and not restore the modern hold. The control
 * changes ONE variable - the epoch's arithmetic - and must reach the opposite outcome through the
 * same old reader: a legacy sidecar's anchor and hold are restored.
 */
describe("CP-ctx-068 T22 - rollback readers admit a modern sidecar carrying anchor and hold", () => {
    const ROLLBACK_READERS = [
        "01ed4385f3eb8fcfff526ac47222b5fbfe06c85d",
        "b2cd574f0cb5b2a21f34dc8d3ae933708dc621d3",
    ]
    async function written(descriptor: OrdinaryBodyCounterDescriptor | null, registry: any) {
        const { state, epoch, messages } = await buildArmedState(descriptor, registry)
        state.accumulationAnchor = 3_210
        state.accumulationCounter = 5_345
        const sidecar = await saveAndRead(THIS_BUILD_WRITER, state.sessionId, state, messages)
        // Effective anchor: 12,345 - 5,345. Non-round, safe integer.
        assert.equal(
            sidecar.parsed.session.accumulationAnchor,
            7_000,
            "PREMISE: the anchor is written",
        )
        assert.equal(
            sidecar.parsed.session.contextAwareness.postManagementBaseline?.baselineCount,
            12_345,
            "PREMISE: the hold is written",
        )
        return { sessionId: state.sessionId as string, epoch, messages }
    }
    for (const commit of ROLLBACK_READERS) {
        it(`${commit.slice(0, 7)}: admitted; modern anchor cleared and re-armed; modern hold not restored`, async () => {
            const registry = await currentRegistry()
            const oldReader = await loadReaderAt(commit)
            const modern = await written(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, registry)
            assert.equal(
                hasLegacyOrdinaryArithmetic(modern.epoch),
                false,
                "PREMISE: modern arithmetic",
            )
            const restored: any = oldReader.createSessionState(registry)
            restored.sessionId = modern.sessionId
            const decoded = await oldReader.restoreFromPersistence(
                restored,
                modern.sessionId,
                noopLogger,
                modern.messages,
            )
            assert.ok(decoded, "the rollback reader admits the sidecar")
            assert.equal(restored.persistedStateUnreadable, null, "and does not refuse it")
            assert.equal(restored.accumulationAnchor, undefined, "the modern anchor is cleared")
            assert.equal(restored.accumulationAnchorNeedsReset, true, "and its capture re-armed")
            assert.equal(restored.accumulationNeedsDerive, false)
            assert.equal(restored.accumulationCounter, 0)
            assert.equal(
                restored.contextAwareness.postManagementBaseline,
                null,
                "the modern hold is not restored",
            )

            // CONTROL - the same old reader over a LEGACY sidecar restores both.
            const legacy = await written(null, registry)
            assert.equal(
                hasLegacyOrdinaryArithmetic(legacy.epoch),
                true,
                "PREMISE: legacy arithmetic",
            )
            const control: any = oldReader.createSessionState(registry)
            control.sessionId = legacy.sessionId
            assert.ok(
                await oldReader.restoreFromPersistence(
                    control,
                    legacy.sessionId,
                    noopLogger,
                    legacy.messages,
                ),
            )
            assert.equal(control.accumulationAnchor, 7_000, "CONTROL: a legacy anchor is restored")
            assert.equal(control.accumulationNeedsDerive, true)
            assert.equal(
                control.contextAwareness.postManagementBaseline?.baselineCount,
                12_345,
                "CONTROL: a legacy hold is restored",
            )
        })
    }
})
