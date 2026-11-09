// Author: Partner-Opus 2026-11-08T19:08-06:00
/**
 * CP-ctx-074 §2.15 (M3d): the v1 import packet — what the v1-domain extractor hands the v2
 * importer. Identities are v1 message IDs and tool call IDs only: the v2 rows a host importer
 * writes keep both (`v1-migration.bun.ts`), while part IDs and sequence numbers are re-derived
 * on the v2 side. The graph is v1's own validated `OutputAuthorityCandidateGraph`, already
 * filtered to what v1 itself would still present; the importer re-certifies it against the v2
 * rows with v1's validator, so no field here is trusted as a claim.
 */
import { z } from "zod"

export const V1_IMPORT_PACKET_SCHEMA = "icm.v1-import/1" as const
const id = z.string().min(1)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

/** A numbered residual is a LOSS the operator must see and Sean must decide on; a by-design
 *  entry is a difference v1 itself would also produce on restart (it renders the same or more). */
export const V1ImportResidual = z
    .object({
        code: z.string().min(1),
        kind: z.enum(["by-design", "loss"]),
        count,
        detail: z.string().min(1),
    })
    .strict()
export type V1ImportResidual = z.infer<typeof V1ImportResidual>

const totals = z.object({ manageTokenCounter: count, totalManageTokens: count }).strict()
export const V1CarriedState = z
    .object({
        activated: z.boolean(),
        checkpointEpoch: count,
        managementCycleCount: count,
        capacityManagementOccurred: z.boolean(),
        resetCount: count,
        initManagementUsedThisEpoch: z.boolean(),
        resetNoticeShown: z.boolean(),
        stats: totals
            .extend({ counterEpoch: id.optional(), epochTotals: z.record(id, totals).optional() })
            .strict(),
        /** v1's init-control record: its invoker's message/call and the pre-command latch. */
        initControl: z
            .object({ messageID: id, callID: id, epoch: count, used: z.boolean() })
            .strict()
            .nullable(),
        /** v1's effective anchor; restored only when v1's binding gate passed. */
        accumulationAnchor: z.number().finite().nonnegative().nullable(),
        /** v1's saved accepted reading binding with the epoch it validates against (R-92). */
        readingBinding: z.object({ epoch: id, binding: z.record(z.string(), z.unknown()) }).strict().nullable(),
    })
    .strict()
export type V1CarriedState = z.infer<typeof V1CarriedState>

export const V1ImportPacket = z
    .object({
        schema: z.literal(V1_IMPORT_PACKET_SCHEMA),
        sessionID: id,
        source: z
            .object({
                /** ICM package version of the extractor build. */
                icmVersion: z.string().min(1),
                /** `persistedVersion` of the decoded sidecar; null when the session had none. */
                sidecarVersion: count.nullable(),
            })
            .strict(),
        /** v1's restart numbering of the history it restored against, minus untagged receipts. */
        labels: z.array(z.object({ messageID: id, ordinal: count }).strict()),
        /** The latest completed native compaction in that history, if any. `processed`: v1's
         *  compaction reset already covers it, so the v2 summary row is a processed boundary. */
        compaction: z
            .object({ userMessageID: id, summaryMessageID: id, processed: z.boolean() })
            .strict()
            .nullable(),
        graph: z.unknown().nullable(),
        regions: z
            .object({ revisions: z.record(z.string(), z.unknown()), evidence: z.record(z.string(), z.unknown()) })
            .strict(),
        state: V1CarriedState.nullable(),
        residuals: z.array(V1ImportResidual),
        /** v1 itself would not run this session's management (refused load, unconvertible record). */
        refusal: z.object({ code: z.string().min(1), detail: z.string().min(1) }).strict().nullable(),
    })
    .strict()
export type V1ImportPacket = z.infer<typeof V1ImportPacket>

export function parseV1ImportPacket(value: unknown): V1ImportPacket {
    return V1ImportPacket.parse(value)
}
