/** Shared message-scale projection. This leaf does not depend on the graph validator or replay. */
import type { CompressJournal } from "./types"
import type { CandidateCompressionRecord } from "./output-authority-candidate-graph"
import { decodeRecordedV6ExactWrapper } from "./output-authority-historical-v6"

export function candidateCompressionProjection(records: readonly CandidateCompressionRecord[]): CompressJournal {
    return records.map((record) => {
        if (record.kind === "recorded-v6-exact-compress") return decodeRecordedV6ExactWrapper(record).historical.record
        if (record.kind !== "exact-compress") return record
        const { outputEffects, ...messageTopology } = record
        void outputEffects
        // Output topology is validated separately; never infer old induced parents.
        return { ...messageTopology, inducedOutputIds: [] }
    })
}
