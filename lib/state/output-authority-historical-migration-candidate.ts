/** CP054 H2. Pure v6 snapshot -> ONE validated mixed graph. No publication/installation.
 * Separate orchestration module keeps the graph -> output validator dependency acyclic.
 * A failure leaves the caller's entire old snapshot authoritative, never installed halves.
 */
import type { BlockRemovalRecord, LegacyCompressRecord, WithParts } from "./types"
import { buildRawMessageIndex } from "../messages/active-representation"
import { validateJournalRecordShape } from "./migration"
import {
    decodeHistoricalV6ExactRecord,
    validateHistoricalV6InducedRevision,
} from "./output-authority-historical-v6"
import {
    buildOutputAuthorityMigrationCandidate,
    decodeLegacyOutputAuthorityInput,
    OutputAuthorityMigrationDecodeError,
} from "./output-authority-migration-candidate"
import {
    validateOutputAuthorityCandidateGraph,
    type OutputAuthorityCandidateGraph,
    type CandidateCompressionRecord,
} from "./output-authority-candidate-graph"

export function buildHistoricalV6AuthorityMigrationCandidate(
    value: unknown,
    messages: readonly WithParts[],
): {
    graph: OutputAuthorityCandidateGraph
    replay: ReturnType<typeof validateOutputAuthorityCandidateGraph>
    installable: false
} {
    const fail = (): never => {
        throw new OutputAuthorityMigrationDecodeError(
            "invalid historical v6 graph snapshot; preserve old authority",
        )
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) fail()
    const snapshot = value as Record<string, unknown>
    if (
        Object.getPrototypeOf(snapshot) !== Object.prototype &&
        Object.getPrototypeOf(snapshot) !== null
    )
        fail()
    if (
        ["historicalOutputPrefix", "records", "outputs"].some((key) => Object.hasOwn(snapshot, key))
    )
        fail()
    const own = (key: string): unknown => {
        const descriptor = Object.getOwnPropertyDescriptor(snapshot, key)
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return fail()
        return descriptor.value
    }
    if (own("persistedVersion") !== 6) fail()
    const journal = own("compressJournal")
    if (!Array.isArray(journal)) fail()
    const records: CandidateCompressionRecord[] = (journal as unknown[]).map((entry, index) => {
        if (!entry || typeof entry !== "object") return fail()
        const kind = Object.getOwnPropertyDescriptor(entry, "kind")
        if (!kind || !("value" in kind)) return fail()
        if (kind.value === "exact-compress") return decodeHistoricalV6ExactRecord(entry).historical
        if (kind.value !== "legacy-compress" && kind.value !== "block-removal") return fail()
        validateJournalRecordShape(entry, index)
        return structuredClone(entry) as LegacyCompressRecord | BlockRemovalRecord
    })
    const legacyCompressedMessageIds = own("legacyCompressedMessageIds")
    const nextCompressBlockId = own("nextCompressBlockId")
    // Output migration already refuses any own new-authority marker. Old records are decoded
    // first; neither an invalid new record nor a half-built graph is retried as compatibility.
    const decodeOutputs = () => {
        try {
            const decoded = decodeLegacyOutputAuthorityInput(snapshot)
            return {
                decoded,
                outputs: buildOutputAuthorityMigrationCandidate(decoded, messages).candidate,
            }
        } catch {
            // The incumbent decoder includes per-call diagnostics. The historical combined
            // boundary must not expose absent/quarantined addresses through those errors.
            throw new OutputAuthorityMigrationDecodeError(
                "historical output revisions/baselines invalid; preserve old authority",
            )
        }
    }
    const { decoded, outputs } = decodeOutputs()
    for (const rows of Object.values(decoded.revisions))
        for (const row of rows) {
            if (
                row.source === "compress-induced" &&
                (row.commit.kind === "tool-call" || row.commit.kind === "request-tail")
            )
                validateHistoricalV6InducedRevision(row)
        }
    const graph: OutputAuthorityCandidateGraph = {
        records,
        outputs,
        historicalOutputPrefix: "recorded-v6",
        legacyCompressedMessageIds: structuredClone(legacyCompressedMessageIds) as string[],
        nextCompressBlockId: nextCompressBlockId as number,
    }
    const replay = validateOutputAuthorityCandidateGraph(graph, buildRawMessageIndex(messages), {
        rawMode: "historical",
    })
    return { graph, replay, installable: false }
}
