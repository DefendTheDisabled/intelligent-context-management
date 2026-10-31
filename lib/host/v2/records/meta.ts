import { z } from "zod"

const seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const call = z.object({ seq, callId: z.string().min(1) }).strict()
/** No body or row-ID slot exists in this grammar. Core remaps typed IDs, never opaque meta. */
export const RecordMeta = z
    .object({
        v: z.literal(1),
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
            .object({ seq, tag: z.enum(["task_result", "task_error"]) })
            .strict()
            .optional(),
        origin: z.literal("shell-result").optional(),
        bodyStart: seq.optional(),
        bodyEnd: seq.optional(),
        counter: z.string().optional(),
        basis: z.enum(["token", "character"]).optional(),
        tier: z.string().optional(),
        withheldTokens: seq.optional(),
    })
    .strict()
export type IcmRecordMeta = z.infer<typeof RecordMeta>
