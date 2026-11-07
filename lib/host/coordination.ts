/** Process-stable coordination: the log write chains and, since cost fix S2, the process-wide stored-row
 * index budget, (cost fix D2) cold-restoration admission and (D3 P2) the recovery-retention ceiling. Core owns enrollment (CP-ctx-074 C-5). No SessionLease or second presentation/persistence
 * authority on the 3.x path. */
export interface CoordinationHolder {
    logs: {
        writeChains: Map<string, Promise<void>>
        ensuredLogDirs: Set<string>
        sessionStartDates: Map<string, string>
    }
    /** Cost fix S2 (recheck SH2): the process-wide stored-row index budget, shared by every ICM
     * activation in the process (one per Location). Created on first use; additive, so a packet
     * without a row index never touches it. A change to its member shape bumps the protocol. A pool
     * created by the C1 packet also carries an unused `builds` field (its removed background-build
     * queue); seeding (C2) neither reads nor writes it. */
    rowIndexPool?: { readonly budgetBytes: number; readonly members: Set<unknown> }
    /** Cost fix D2: the process-wide first-come admission of cold restoration (host/v2/cold-admission.ts).
     * Additive and optional, like the pool: a packet without it never touches it. */
    coldAdmission?: { readonly slots: number; active: number; readonly waiting: Array<() => void> }
    /** Cost fix D3 P2 (director 2026-11-07): the process-wide ceiling on render reads retained for recovery
     * (host/v2/recovery-retention.ts). Separate from the index pool, so retention never evicts an index. Additive. */
    recoveryRetention?: { ceilingBytes: number; usedBytes: number }
}

const slot = Symbol.for("icm.coordination")
export const COORDINATION_PROTOCOL_VERSION = 3
type Envelope = { protocolVersion: number; holder: CoordinationHolder }

/** Never version the slot: incompatible packets must not silently split queues. */
export function coordinationHolder(): CoordinationHolder {
    const shared = globalThis as typeof globalThis & { [slot]?: Envelope }
    const existing = shared[slot]
    if (existing) {
        if (existing.protocolVersion !== COORDINATION_PROTOCOL_VERSION) {
            throw new Error(
                "ICM coordination protocol is incompatible; restart without mixed packet versions",
            )
        }
        return existing.holder
    }
    const holder: CoordinationHolder = {
        logs: { writeChains: new Map(), ensuredLogDirs: new Set(), sessionStartDates: new Map() },
    }
    shared[slot] = { protocolVersion: COORDINATION_PROTOCOL_VERSION, holder }
    return holder
}
