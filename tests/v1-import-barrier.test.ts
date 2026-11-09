// Author: Partner-Opus (ses_e42603918fferTKxxLdkpItjV9) 2026-11-09T05:40-06:00
// The v6-conversion review's F1 (relay 2026-11-09T05-13_review_icm3-v6-record-conversion.md): a carried
// v1 migration barrier keeps ITS OWN commit boundary. v1's migration builder anchors a barrier at
// `legacy-message {originMessageId}` when a completed ordinary output's prune/sweep mark has one
// matching coarse origin (output-authority-migration-candidate.ts:481-500, 721-743), and unanchored
// otherwise. v1 stops presenting an anchored barrier once its author row is gone, so a suffix revert
// or a prefix fork restores the raw output; the converter used to re-stamp every barrier unanchored,
// which kept that output pruned in v2. The opposing control is the same barrier unanchored, which
// both v1 and v2 keep pruned. Built from the reviewer's barrier-probe.mts (Associate-GPT
// ses_e40114b1affe), over a fixture holding frozen v6 records (the newly admitted family) and over
// v7-only fixtures (the same barrier in a session that never held a v6 record).
import assert from "node:assert/strict"
import { after, describe, it } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { engineFor, PINS, rebuildMessages, releaseClock } from "./fixtures/v1-import/generate-v1"
import { pinAvailable, pinnedV1At, releasePinnedV1At } from "./instruments/icm3-pinned-v1-at"
import { makePreCutoverOutputSidecar } from "./output-authority-fixtures"
import { accepted, aliasOf, fixture, importSource, presented, seqOf, survivingV1Ids, v1Presents } from "./v1-import-lifetime-helpers"

after(() => {
    releaseClock()
    releasePinnedV1At()
})

const missing = (Object.values(PINS) as string[]).filter((pin) => !pinAvailable(pin))
const skip = missing.length ? `canonical pin objects absent (${missing.join(", ")}); the pinned v1 code is read from Git` : false

const migrationAt = () =>
    pinnedV1At(PINS["92e6c4f4"], [
        "lib/state/output-authority-migration-candidate.ts",
        "lib/state/output-authority-candidate-graph.ts",
        "lib/messages/active-representation.ts",
        "lib/state/output-authority-graph-fork.ts",
    ])

const NEVER_ANCHORED = new Set(["edit", "write", "question"])

/** An originally raw, presented, completed ordinary output early enough to leave rows to fork through
 * and a later author row whose removal leaves the output in place. */
async function chooseTarget(name: string) {
    const { source: original, rows } = fixture(name)
    const full = rebuildMessages(original.rows)
    const file = JSON.parse(original.sidecar!)
    const migration = await migrationAt()
    const authorIndex = full.length - 1
    const author = full[authorIndex].info.id
    for (let index = 0; index < authorIndex - 2; index++) {
        for (const part of full[index].parts as any[]) {
            if (part.type !== "tool" || part.state?.status !== "completed" || NEVER_ANCHORED.has(part.tool)) continue
            if (file.graph.outputs.revisions[part.callID] !== undefined) continue
            const legacy = makePreCutoverOutputSidecar({ toolIds: [part.callID], origins: { [part.callID]: { source: "prune", originMessageId: author } } })
            const input = { manage: { ...legacy.manage, revisions: {} } }
            const generated = migration.buildOutputAuthorityMigrationCandidate(migration.decodeLegacyOutputAuthorityInput(input), full).candidate
            const barrier = generated.revisions[part.callID]?.revisions.at(-1)
            if (barrier?.commit?.kind !== "legacy-message") continue
            const withBarrier = structuredClone(file)
            withBarrier.graph.outputs.revisions[part.callID] = generated.revisions[part.callID]
            const probe = { ...original, sidecar: JSON.stringify(withBarrier) }
            if ((await v1Presents(probe)).forms[part.callID] !== "journal-prune") continue
            return { original, rows, full, file, migration, callID: part.callID as string, generated, author, authorIndex }
        }
    }
    throw new Error(`${name}: no originally raw, presented output before a later author row`)
}

const FIXTURES = ["v6-records.92e6c4f4", "two-applications.92e6c4f4"]

describe("v6-review F1: a carried migration barrier keeps its own commit boundary", { skip }, () => {
    for (const name of FIXTURES)
        for (const anchored of [true, false])
            it(`${name}, ${anchored ? "anchored at its coarse origin" : "unanchored control"}: present, revert and prefix fork as v1`, async () => {
                const t = await chooseTarget(name)
                const sidecar = structuredClone(t.file)
                sidecar.graph.outputs.revisions[t.callID] = structuredClone(t.generated.revisions[t.callID])
                if (!anchored) sidecar.graph.outputs.revisions[t.callID].revisions.at(-1).commit = { kind: "legacy-unanchored" }
                const source = { ...t.original, sidecar: JSON.stringify(sidecar), name: `${name}-${anchored ? "anchored" : "unanchored"}-barrier` }
                t.migration.validateOutputAuthorityCandidateGraph(sidecar.graph, t.migration.buildRawMessageIndex(t.full), { rawMode: "historical" })
                const beforeV1 = await v1Presents(source)
                assert.equal(beforeV1.forms[t.callID], "journal-prune")
                const r = await importSource(source, t.rows)
                accepted(r.report)
                assert.deepEqual(await presented(r.fake, r.sessionID), beforeV1, "presented as v1 before any lifecycle change")
                // The packet carries the barrier's own boundary, never a re-stamped one.
                const carried = (r.packet.graph as any).outputs.revisions[t.callID].revisions.at(-1)
                assert.deepEqual(carried.commit, anchored ? { kind: "legacy-message", messageId: t.author } : { kind: "legacy-unanchored" })

                // Prefix fork through the row before the author: v1's own graph-fork remapper versus Core's fork.
                const childID = `ses_barrier_${name.replace(/\W/g, "_")}_${anchored}`
                const throughID = t.full[t.authorIndex - 1].info.id
                const childFork = r.fake.drive.fork({ sessionID: childID as any, eventID: `evt_${childID}`, through: await seqOf(r.fake, r.sessionID, throughID) } as any)
                const child = createFake([], { sessionID: childID, snapshot: childFork.snapshot } as any)
                await child.domain.register({ ...FOUNDATION_OWNER, owns: () => true } as any)
                const sourceIDs = new Set(t.full.map((m: any) => m.info.id))
                const messageIDMap = Object.fromEntries(childFork.event.rows.filter(([id]: any) => sourceIDs.has(id)))
                const partIDMap: Record<string, string> = {}
                const target = t.full.filter((m: any) => messageIDMap[m.info.id]).map((m: any) => {
                    const copy = structuredClone(m)
                    copy.info.id = messageIDMap[m.info.id]
                    copy.info.sessionID = childID
                    copy.parts = copy.parts.map((p: any) => {
                        const old = p.id
                        p.id = `childpart_${old}`
                        partIDMap[old] = p.id
                        p.messageID = copy.info.id
                        p.sessionID = childID
                        return p
                    })
                    return copy
                })
                const copiedCallIDs = target.flatMap((m: any) => m.parts.filter((p: any) => p.type === "tool").map((p: any) => p.callID))
                const forked = t.migration.projectForkedOutputAuthorityCandidateGraph(sidecar.graph, t.full, {
                    sourceSessionID: source.session.id, targetSessionID: childID, messageIDMap, partIDMap, copiedCallIDs,
                }, target)
                const v1 = await engineFor("92e6c4f4")
                const childState = v1.createSessionState()
                childState.sessionId = childID
                childState.outputAuthority = forked.graph
                const v1ForkKind = v1.buildManagementActiveView(childState, target, [t.callID]).get(t.callID).kind
                const v2ForkKind = (await presented(child, childID)).forms[t.callID] ?? "raw-terminal"
                assert.equal(v1ForkKind, anchored ? "raw-terminal" : "journal-prune", "v1 fork oracle")
                assert.equal(v2ForkKind, v1ForkKind, "the fork copy presents the output as v1's fork does")

                // Suffix revert from the author row: the output survives, its anchored author does not.
                await r.fake.drive.revert(await seqOf(r.fake, r.sessionID, t.author))
                const afterV1 = await v1Presents(source, await survivingV1Ids(r.fake, r.sessionID, r.packet), aliasOf(r.packet))
                assert.equal(afterV1.forms[t.callID], anchored ? undefined : "journal-prune", "v1 revert oracle")
                assert.deepEqual(await presented(r.fake, r.sessionID), afterV1, "after the revert v2 presents as v1")
            })
})
