import type { IcmV2QueueBasis, IcmV2ShellResultSpan } from "./session-state"

/** Type-only M1b merge seam. Replace these imports with M1b's concrete exported
 * basis/span types at integration, rather than using the shared generic defaults.
 * No policy-view, reader or compiler implementation belongs in this lane. */
export interface M1bQueueBasis extends IcmV2QueueBasis {}
export interface M1bShellResultSpan extends IcmV2ShellResultSpan {}
