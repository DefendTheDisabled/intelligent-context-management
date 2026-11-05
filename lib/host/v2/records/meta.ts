import { z } from "zod"

const seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const call = z.object({ seq, callId: z.string().min(1) }).strict()
export const ICM_RECORD_META_VERSION = 2
/** Inclusive row-seq runs, canonical and compact; never ordinals, row IDs or inherited O. */
const direct = z.array(z.tuple([seq, seq])).superRefine((runs, ctx) => {
    let previous = -2
    for (const [index, [lo, hi]] of runs.entries()) {
        if (lo > hi || lo <= previous + 1)
            ctx.addIssue({
                code: "custom",
                path: [index],
                message: "Direct selection must use ordered, disjoint, coalesced intervals",
            })
        previous = hi
    }
})
/** No body or row-ID slot exists in this grammar. Core remaps typed IDs, never opaque meta. */
export const RecordMeta = z
    .object({
        v: z.literal(ICM_RECORD_META_VERSION),
        kind: z.enum([
            "exact-compress",
            "legacy-compress",
            "block-removal",
            "tool",
            "region",
            "applied-call",
            "withholding",
            "floor",
        ]),
        blockId: seq.optional(),
        authored: call.optional(),
        executor: z.string().min(1).optional(),
        edgeOrder: seq.optional(),
        range: z.object({ startSeq: seq, endSeq: seq }).strict().optional(),
        direct: direct.optional(),
        preserve: z
            .array(
                z
                    .object({
                        callId: z.string().min(1),
                        parentSeq: seq,
                        reason: z.literal("authored-preserve"),
                    })
                    .strict(),
            )
            .optional(),
        effects: z
            .array(
                z
                    .object({
                        callId: z.string().min(1),
                        parentSeq: seq,
                        disposition: z.enum(["surviving-revision", "subsumed-by-parent-removal"]),
                        parentBases: z
                            .array(
                                z.enum([
                                    "authored-retained",
                                    "configured-protection",
                                    "file-hold",
                                    "step-hold",
                                    "protected-user",
                                    "callback-hold",
                                ]),
                            )
                            .optional(),
                    })
                    .strict(),
            )
            .optional(),
        source: z.enum(["prune", "extract-distill", "compress-induced", "sweep"]).optional(),
        form: z
            .enum(["prune", "extract-distill", "legacy-question", "legacy-edit", "legacy-write"])
            .optional(),
        region: z
            .object({ seq, tag: z.enum(["task_result", "task_error"]), launchSeq: seq.optional() })
            .strict()
            .optional(),
        origin: z.literal("shell-result").optional(),
        bodyStart: seq.optional(),
        bodyEnd: seq.optional(),
        counter: z.string().optional(),
        basis: z.enum(["token", "character"]).optional(),
        tier: z.string().optional(),
        withheldTokens: seq.optional(),
        withholdingLocator: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    })
    .strict()
/** R-78/R-80: exact D is explicit; legacy is the v1 no-topology kind, not an empty D. */
export const CarrierMeta = z.discriminatedUnion("kind", [
    RecordMeta.extend({ kind: z.literal("exact-compress"), blockId: seq, direct }),
    RecordMeta.extend({
        kind: z.literal("legacy-compress"),
        blockId: seq,
        direct: z.never().optional(),
    }),
])
export type IcmRecordMeta = z.infer<typeof RecordMeta>
