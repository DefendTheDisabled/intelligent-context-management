import { isDeepStrictEqual } from "node:util"
import type { CoreView } from "./records/types"
import type { DecodedRecordHistory, RecordGraph } from "./records/read"

/**
 * Gap Phase 2 G4-A (design c5605ef section 2; review 47ecc86e section 5): one record decode per cold preparation.
 * A cold preparation's restore selection (cold-selection derive) and its lifecycle restore (readPolicyView) decode
 * the same records over the same physical rows D2 shares. The derive offers private CLONES of its decoded products
 * with every input the decode reads; the restore takes them, once, only when each of its own actual arguments is
 * equal, and decodes as today otherwise. The decode is a pure function of those arguments (records/read.ts
 * decodeRecordFacts), so equal arguments give an equal product; a test-mode guard decodes afresh and compares.
 * Nothing is persisted, shared across sessions or requests, or kept past the restore.
 */
export interface ColdDecodeKey {
    /** The handover-scoped, orphan-filtered view both decodes read, by value. */
    readonly view: Pick<CoreView, "revision" | "enrolledSeq" | "owner" | "fork" | "template" | "population" | "rows" | "records" | "commits">
    readonly handover: number | null
    /** The imported companions mapRows folded, after the handover filter. */
    readonly companions: readonly number[]
    readonly highWater: number
    /** The ordered record IDs each decode was given: the graph's entries and the history's applicable set. */
    readonly graphIDs: readonly string[]
    readonly historyIDs: readonly string[]
}
export interface ColdDecodeOffer {
    /** The physical raw array the derive decoded; the restore must have read exactly this array. */
    readonly raw: readonly unknown[]
    readonly key: ColdDecodeKey
    readonly graph: RecordGraph
    readonly history: DecodedRecordHistory
    readonly decodeMs: { readonly graph: number; readonly history: number }
    readonly cloneMs: number
}
export function coldDecodeKey(readable: CoreView, handover: number | null, companions: readonly number[], highWater: number,
    graph: readonly { readonly id: string }[], history: readonly { readonly id: string }[]): ColdDecodeKey {
    const { revision, enrolledSeq, owner, fork, template, population, rows, records, commits } = readable
    return { view: { revision, enrolledSeq, owner, fork, template, population, rows, records, commits }, handover,
        companions: [...companions], highWater, graphIDs: graph.map((entry) => entry.id), historyIDs: history.map((entry) => entry.id) }
}
/** The products the restore may take, or why not. History is shared only when its applicable set is also equal. */
export function matchColdDecode(offer: ColdDecodeOffer | undefined, raw: readonly unknown[] | undefined, key: ColdDecodeKey):
    { graph?: RecordGraph; history?: DecodedRecordHistory; reason?: string } {
    if (!offer) return { reason: "no offer" }
    if (shareOff) return { reason: "disabled" }
    if (offer.raw !== raw) return { reason: "raw rows" }
    if (offer.key.handover !== key.handover) return { reason: "handover" }
    if (offer.key.highWater !== key.highWater) return { reason: "high-water" }
    if (!isDeepStrictEqual(offer.key.companions, key.companions)) return { reason: "companions" }
    if (!isDeepStrictEqual(offer.key.graphIDs, key.graphIDs)) return { reason: "graph entries" }
    if (!isDeepStrictEqual(offer.key.view, key.view)) return { reason: "view" }
    return isDeepStrictEqual(offer.key.historyIDs, key.historyIDs)
        ? { graph: offer.graph, history: offer.history } : { graph: offer.graph, reason: "history applicable set" }
}

let shareOff = false
/** Test-only: G4-A off, as before it (the control arm): the derive copies and offers nothing, and the restore decodes. */
export function setColdDecodeShareForTests(enabled: boolean): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setColdDecodeShareForTests is test-only")
    shareOff = !enabled
}
let offerPlant: ((original: { graph: RecordGraph; history: DecodedRecordHistory }, offer: ColdDecodeOffer) => void) | undefined
/** Whether the derive offers its decode (false only in the test control arm, review c747e685 S1). */
export const coldDecodeShareEnabled = (): boolean => !shareOff
/** Test-only: observe each offer beside the derive's own (uncloned) products, to prove private ownership. */
export function plantColdDecodeOfferForTests(plant?: typeof offerPlant): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("plantColdDecodeOfferForTests is test-only")
    offerPlant = plant
}
/** The derive's offer point: the plant (tests only) sees the originals and the offer. */
export function offeredColdDecode(original: { graph: RecordGraph; history: DecodedRecordHistory }, offer: ColdDecodeOffer): ColdDecodeOffer {
    offerPlant?.(original, offer)
    return offer
}
