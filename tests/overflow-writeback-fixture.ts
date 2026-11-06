/**
 * Test fixture: v1 tier zero's overflow-projection writeback (an O value's retained basis).
 *
 * `recordProjectionWriteback` and `projectionWritebackBasis` were the writer half of CP-ctx-058
 * 5.3 step 6 / EP-D-ii: when v1's overflow tier zero wrote its projected figure to the state, they
 * marked the transaction's origin and built the retained `ContextCountBasis` the next transform
 * reasons from. Their only production caller left with tier zero, so they left `lib` (CP-ctx-074
 * necessity recheck N4) and live here unchanged, so the retained-O consumers these suites test
 * (continuation, the unbound rule, refusal) still receive the basis v1 wrote.
 *
 * NOTE for readers: no 3.x producer writes an `overflow-projection` basis, and the basis is
 * process-only (EP-D-ii), so on 3.x those consumers have no live input. They stay in `lib` until
 * that is decided; this fixture is what keeps their tests meaningful meanwhile.
 */
import type {
    ContextCountBasis,
    CoveredProjectionPart,
    OverflowProjectionTransaction,
} from "../lib/state/types"

/** 5.2 row 5: the value now on the state came from OVERFLOW, so the transaction says so. */
export function recordProjectionWriteback(
    transaction: OverflowProjectionTransaction | null | undefined,
): void {
    if (!transaction) return
    transaction.origin = "overflow-projection"
}

/**
 * The RETAINED basis for a value overflow itself wrote, read from the transaction AFTER
 * `recordProjectionWriteback` set its origin. With no transaction bound the origin is still
 * overflow's and only the descriptor is unknown.
 */
export function projectionWritebackBasis(
    transaction: OverflowProjectionTransaction | null | undefined,
    consumedReasoning: number,
    fallbackScope: string | null,
    /** Every part this projection's growth term priced; a successor charges the rest once. */
    coveredParts: CoveredProjectionPart[] | null,
): ContextCountBasis {
    return {
        origin: transaction?.origin ?? "overflow-projection",
        basisId:
            transaction?.projectionBasisId ?? transaction?.currency.profile?.profileId ?? null,
        countedScope: transaction?.countedScope ?? fallbackScope,
        consumedReasoning,
        degradation: transaction?.degradation ?? null,
        // R11: the transaction's currency, not a reconstruction from the current route.
        projectionIdentity: transaction?.currency.identity ?? null,
        projectionProfile: transaction?.currency.profile ?? null,
        coveredParts,
    }
}
