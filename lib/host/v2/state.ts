import { z } from "zod"

/** CP-ctx-074 C-9 / §2.14. Only irreducible policy history, never record bodies. */
export const ICM_STATE_SCHEMA = "icm.v2.state/1" as const
export const ICM_STATE_VERSION = 1
const ordinal = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const totals = z.object({ manageTokenCounter: ordinal, totalManageTokens: ordinal }).strict()
const id = z.string().min(1)
/** R-92: v1's saved `acceptedReadingBinding` with the `ordinaryCounterEpoch` it validates against
 * (V state/persistence.ts saves both). Structure only: restore applies v1's own rules
 * (`restoreAcceptedReadingBinding`), which also refuse a binding bound in another session. */
const readingBinding = z
    .object({
        epoch: id,
        binding: z
            .object({
                sessionId: id,
                reading: z
                    .object({ messageId: id, timeCreated: ordinal, stepFinishPartId: id.optional() })
                    .strict(),
                identity: z
                    .object({ providerId: id, modelId: id, apiModelId: id.nullable() })
                    .strict(),
                conflicted: z.literal(true).optional(),
            })
            .strict(),
    })
    .strict()
export type IcmV2ReadingBinding = z.infer<typeof readingBinding>
const initControl = z
    .object({
        messageID: z.string().min(1),
        seq: ordinal,
        callID: z.string().min(1).optional(),
        source: z.enum(["tool", "session"]),
        epoch: ordinal,
        used: z.boolean(),
        /** A7-02, v1 CP-ctx-068 R4's saved-phase diagnostic, scoped to this record: present while a
         * management phase was open at this record's last K-8 write. `init-management` writes it with
         * the record (v1's candidate saves `managementPhaseActive: true`); the policy-event writer
         * mirrors the live phase onto a current-epoch record. Evidence for returning the opportunity
         * after a restart cut the phase short (lifecycle.ts), never phase authority. Absent: not known
         * open, so a restart keeps the opportunity spent. */
        phaseOpen: z.literal(true).optional(),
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
        /** R41 token anchor (CP-ctx-074 §2.14): v1's effective anchor, `max(0, figure - counter)`
         * as the zeroing that wrote it saw them, in the governing policy figure's own currency,
         * exact and unrounded. A restart rebuilds the counter against it (v1's resume rebuild, `max(0, figure - anchor)`, in
 * the accounting kernel's restoreWork).
         * `null` is unestablished: nothing was anchored yet, or a compaction reset cleared it
         * before any figure existed (R-50), so the next governing figure seeds it. Never a row
         * position, and never derived from one. */
        accumulationAnchor: z.number().finite().nonnegative().nullable().default(null),
        /** Last policy-reset compaction, in the writing session's sequence space. */
        compactionProcessedSeq: ordinal.nullable().default(null),
        writerSessionID: z.string().min(1).nullable().default(null),
        /** Statistics adoption only, not a delta/counter or AP-transition proof. */
        normalizationsAdoptedThrough: ordinal.default(0),
        /** R-70: the CAS base and identity of our last atomic template write. */
        labelTemplateBase: ordinal.nullable().default(null),
        labelTemplateHash: z.string().min(1).nullable().default(null),
        /** R-92: the accepted reading's identity evidence, so a restart continues the same model's
         * epoch (v1 CP-ctx-068 R1). `null`: nothing accepted, or it could not be bound. */
        readingBinding: readingBinding.nullable().default(null),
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
        accumulationAnchor: null,
        compactionProcessedSeq: null,
        writerSessionID: null,
        normalizationsAdoptedThrough: 0,
        labelTemplateBase: null,
        labelTemplateHash: null,
        readingBinding: null,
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

/** R-92: the K-8 `readingBinding` for the kernel's accepted binding and the epoch it was bound under.
 * v1 saves both with every sidecar write (V state/persistence.ts); a binding cannot validate without its
 * epoch, so neither is saved alone. Application commits and the policy-event writer both stamp it. */
export function readingBindingFor(kernel: {
    readonly acceptedReadingBinding: IcmV2ReadingBinding["binding"] | null
    readonly ordinaryCounterEpoch: string | null
}): IcmV2ReadingBinding | null {
    return kernel.acceptedReadingBinding && kernel.ordinaryCounterEpoch
        ? { epoch: kernel.ordinaryCounterEpoch, binding: structuredClone(kernel.acceptedReadingBinding) }
        : null
}

/** The kernel fields a K-8 anchor is written from; a `SessionState` satisfies it structurally. */
export interface IcmV2AccumulationFacts {
    readonly accumulationAnchor: number | undefined
    readonly accumulationCounter: number
    readonly accumulationNeedsDerive: boolean
    readonly accumulationAnchorNeedsReset: boolean
}

/** The `accumulationAnchor` a zeroing writes: v1's `effectiveAccumulationAnchor`
 * (state/persistence.ts) over an explicit `figure`, the governing policy figure in the currency the
 * kernel counts in (`null`: none known yet). Floored at 0 as v1 floors it, never rounded. `null`
 * when the kernel holds no anchor. A pending in-process re-anchor is NOT a save-side gate: v1
 * saves the effective anchor even immediately after reset settlement. While a restart rebuild
 * is pending the restored anchor is rewritten unchanged. */
export function accumulationAnchorFor(
    kernel: IcmV2AccumulationFacts,
    figure: number | null,
): number | null {
    if (kernel.accumulationAnchor === undefined) return null
    if (kernel.accumulationNeedsDerive || figure === null) return kernel.accumulationAnchor
    return Math.max(0, figure - kernel.accumulationCounter)
}

// C-9's state-only writer is state-commit.ts; callers own event timing.
// TODO(Phase B): the governing figure is bound by M2a's kernel; the two helpers above take it
// explicitly and nothing here reads one. A cold restore only maps the stored anchor (lifecycle.ts).
// No file I/O, per-step writes, phases, queue, grants, population or record bodies here.
