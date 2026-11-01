import { z } from "zod"

/** CP-ctx-074 C-9 / §2.14. Only irreducible policy history, never record bodies. */
export const ICM_STATE_SCHEMA = "icm.v2.state/1" as const
export const ICM_STATE_VERSION = 1
const ordinal = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const totals = z.object({ manageTokenCounter: ordinal, totalManageTokens: ordinal }).strict()
const initControl = z
    .object({
        messageID: z.string().min(1),
        seq: ordinal,
        callID: z.string().min(1).optional(),
        source: z.enum(["tool", "session"]),
        epoch: ordinal,
        used: z.boolean(),
    })
    .strict()
    .refine(
        (record) =>
            record.source === "tool" ? record.callID !== undefined : record.callID === undefined,
        "Only a tool-source control record carries a call ID",
    )

export const IcmV2StateSchema = z
    .object({
        schema: z.literal(ICM_STATE_SCHEMA),
        activated: z.boolean(),
        checkpointEpoch: ordinal,
        managementCycleCount: ordinal,
        capacityManagementOccurred: z.boolean(),
        resetCount: ordinal,
        initManagementUsedThisEpoch: z.boolean(),
        resetNoticeShown: z.boolean(),
        stats: totals
            .extend({
                counterEpoch: z.string().min(1).optional(),
                epochTotals: z.record(z.string().min(1), totals).optional(),
            })
            .strict(),
        initControlRecord: initControl.nullable(),
        /** Largest issued block label; allocation and lifecycle writes land in C-8/C-9. */
        blockLabelHighWater: ordinal,
        accumulationEpochStart: ordinal.nullable(),
        /** Last policy-reset compaction, in the writing session's sequence space. */
        compactionProcessedSeq: ordinal.nullable().default(null),
        writerSessionID: z.string().min(1).nullable().default(null),
        /** R-70: the CAS base and identity of our last atomic template write. */
        labelTemplateBase: ordinal.nullable().default(null),
        labelTemplateHash: z.string().min(1).nullable().default(null),
        importProvenance: z
            .object({
                icmVersion: z.string().min(1),
                sidecarVersion: ordinal,
            })
            .strict()
            .optional(),
        importedCompanions: z
            .array(ordinal)
            .refine(
                (seqs) => seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]),
                "Imported companion seqs must be strictly increasing",
            ),
    })
    .strict()

export type IcmV2State = z.infer<typeof IcmV2StateSchema>
export interface EncodedIcmV2State {
    version: number
    blob: unknown
}

export function createIcmV2State(): IcmV2State {
    return {
        schema: ICM_STATE_SCHEMA,
        activated: false,
        checkpointEpoch: 0,
        managementCycleCount: 0,
        capacityManagementOccurred: false,
        resetCount: 0,
        initManagementUsedThisEpoch: false,
        resetNoticeShown: false,
        stats: { manageTokenCounter: 0, totalManageTokens: 0 },
        initControlRecord: null,
        blockLabelHighWater: 0,
        accumulationEpochStart: null,
        compactionProcessedSeq: null,
        writerSessionID: null,
        labelTemplateBase: null,
        labelTemplateHash: null,
        importedCompanions: [],
    }
}

export function encodeIcmV2State(state: IcmV2State): EncodedIcmV2State {
    return { version: ICM_STATE_VERSION, blob: IcmV2StateSchema.parse(state) }
}

export function decodeIcmV2State(value: unknown): IcmV2State {
    const envelope = z
        .object({ version: z.literal(ICM_STATE_VERSION), blob: z.unknown() })
        .strict()
        .parse(value)
    return IcmV2StateSchema.parse(envelope.blob)
}

// C-9's state-only writer is state-commit.ts; callers own event timing.
// TODO(C-9): restart re-derivation.
// No file I/O, per-step writes, phases, queue, grants, population or record bodies here.
