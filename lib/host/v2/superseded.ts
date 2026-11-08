/** fix4: work overtaken by ICM's own timing, not a failure. A read or computation that succeeded but whose
 * request, preparation, presentation or basis moved while it ran (or whose hook budget ran out) is refused
 * with this type, so a Core hook can answer neutrally instead of failing the owner: `project` counts the
 * request whole as sent, a floor quote is no quote. Genuine read, storage or corruption errors stay plain
 * `Error`s. Self-contained so any reader can throw it without an import cycle. */
export class IcmV2Superseded extends Error {}
