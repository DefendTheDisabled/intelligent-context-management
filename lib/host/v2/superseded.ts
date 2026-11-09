/** fix4: work overtaken by ICM's own timing, not a failure. A read or computation that succeeded but whose
 * request, preparation, presentation or basis moved while it ran (or whose hook budget ran out) is refused
 * with this type, so a Core hook can answer neutrally instead of counting a hook failure: `project` counts the
 * request whole as sent, a floor quote is no quote. Genuine read, storage or corruption errors stay plain
 * `Error`s. */
import { CorePolicyReadOvertaken } from "./records/errors"

export class IcmV2Superseded extends Error {}

/** ICM's own timing at a hook boundary: a superseded work item, or a policy read a newer context change overtook
 * (which keeps its pre-install refusal type for actions). Every other `CorePreInstallRefusal` remains a failure. */
export const icmOwnTiming = (error: unknown) => error instanceof IcmV2Superseded || error instanceof CorePolicyReadOvertaken