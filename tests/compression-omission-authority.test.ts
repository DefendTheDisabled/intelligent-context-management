import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    COMPRESSION_OMISSION_AUTHORITY,
    convertUnmarkedFloor,
} from "../lib/state/compress-journal.js"

const exactRecord = (blockId: number, omittedMessageIds: string[]): any => ({
    kind: "exact-compress",
    createdBlockId: blockId,
    omittedMessageIds,
})

const legacyRecord = (blockId: number): any => ({
    kind: "legacy-compress",
    createdBlockId: blockId,
})

const base = (extra: Record<string, unknown> = {}): any => ({
    manage: { toolIds: [], messageIds: [], origins: {}, regionRevisions: {}, regionEvidence: {} },
    compressSummaries: [],
    compressJournal: [],
    legacyCompressedMessageIds: [],
    ...extra,
})

describe("CP-ctx-051 §7.3 — unmarked omission-authority conversion", () => {
    it("DD-12 bounded class drops exact-owned flat input and leaves the durable floor unchanged", () => {
        const converted = convertUnmarkedFloor(
            base({
                manage: { toolIds: [], messageIds: ["m1", "m2"] },
                compressJournal: [exactRecord(1, ["m1", "m2"])],
                legacyCompressedMessageIds: ["prior-floor"],
            }),
        )

        assert.equal(converted.state.compressionOmissionAuthority, COMPRESSION_OMISSION_AUTHORITY)
        assert.equal("messageIds" in converted.state.manage, false, "flat authority is dropped")
        assert.deepEqual(converted.state.legacyCompressedMessageIds, ["prior-floor"])
        assert.deepEqual(converted.summary, {
            branch: "bounded-drop",
            oldFlatCount: 2,
            priorFloorCount: 1,
            resultingFloorCount: 1,
            priorMarkerState: "absent",
            droppedFlatCount: 2,
            residueCount: 0,
        })
    })

    it("a persisted legacy-grade record forces the conservative stable union", () => {
        const converted = convertUnmarkedFloor(
            base({
                manage: { messageIds: ["m2", "m1", "m2"] },
                compressJournal: [exactRecord(1, ["m1", "m2"]), legacyRecord(2)],
                legacyCompressedMessageIds: ["m0", "m1"],
            }),
        )

        assert.deepEqual(converted.state.legacyCompressedMessageIds, ["m0", "m1", "m2"])
        assert.equal(converted.summary.branch, "conservative-union")
        assert.equal(converted.summary.residueCount, 0, "record grade, not residue, forced this branch")
        assert.equal(converted.summary.droppedFlatCount, undefined)
    })

    it("an unjournaled summary is composed as legacy and therefore cannot enter the bounded class", () => {
        const converted = convertUnmarkedFloor(
            base({
                manage: { messageIds: ["m1"] },
                compressJournal: [exactRecord(1, ["m1"])],
                compressSummaries: [
                    { blockId: 2, anchorMessageId: "a2", summary: "legacy bridge" },
                ],
            }),
        )

        assert.equal(converted.summary.branch, "conservative-union")
        assert.deepEqual(converted.state.legacyCompressedMessageIds, ["m1"])
    })

    it("R4-4 orphan control: no-legacy is insufficient when even one flat ID lacks exact ownership", () => {
        const converted = convertUnmarkedFloor(
            base({
                manage: { messageIds: ["m1", "orphan"] },
                compressJournal: [exactRecord(1, ["m1"])],
            }),
        )

        assert.equal(converted.summary.branch, "conservative-union")
        assert.equal(converted.summary.residueCount, 1)
        assert.deepEqual(converted.state.legacyCompressedMessageIds, ["m1", "orphan"])
    })

    it("is pure and idempotent when the same unmarked bytes are converted repeatedly", () => {
        const input = base({
            manage: { messageIds: ["m2", "m1", "m2"] },
            compressJournal: [legacyRecord(1)],
            legacyCompressedMessageIds: ["m0", "m1"],
        })
        const before = JSON.stringify(input)

        const first = convertUnmarkedFloor(input)
        const second = convertUnmarkedFloor(input)

        assert.deepEqual(second, first)
        assert.equal(JSON.stringify(input), before, "conversion does not mutate decoded bytes")
        assert.deepEqual(first.state.manage, {}, "legacy flat input is absent from converted state")
    })

    it("an absent flat member is valid bounded input and still acquires the authority marker", () => {
        const input = base({ manage: { toolIds: [] } })
        const converted = convertUnmarkedFloor(input)

        assert.equal(converted.summary.branch, "bounded-drop")
        assert.equal(converted.summary.oldFlatCount, 0)
        assert.equal(converted.state.compressionOmissionAuthority, "journal")
        assert.equal("messageIds" in converted.state.manage, false)
    })
})
