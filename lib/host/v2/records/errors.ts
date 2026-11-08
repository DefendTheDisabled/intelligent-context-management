/** Raised only before a Core write, or after Core explicitly refused the whole batch. */
export class CorePreInstallRefusal extends Error {
    constructor(readonly detail: string) {
        super(
            "The management commit was refused; nothing was applied and the queue is retained whole.",
        )
        this.name = "CorePreInstallRefusal"
    }
}

/** fix4 review R2-B1: a policy read that a newer context change overtook. Still a pre-install refusal for an action
 * (nothing was applied; retry), but ICM's own timing for a Core hook (`icmOwnTiming`), never a failed owner. */
export class CorePolicyReadOvertaken extends CorePreInstallRefusal {}

/** The typed record identifies the refused evidence, not an alternative renderer. */
export class CoreRecordReadRefusal extends CorePreInstallRefusal {
    constructor(
        readonly recordID: string,
        readonly recordKind: string,
        cause: unknown,
    ) {
        super(`ICM record ${recordID} (${recordKind}): ${String(cause)}`)
        this.name = "CoreRecordReadRefusal"
        this.message =
            "Management is unavailable for this session because an ICM record cannot be read; the presented context is unchanged and the queue is retained."
    }
}
