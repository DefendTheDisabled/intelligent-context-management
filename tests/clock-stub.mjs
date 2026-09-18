/**
 * CP-ctx-058 L4 close — a deterministic `Date.now()` for fixture-stability acceptance.
 *
 * The overflow-protection fixtures stamp `Date.now()` per message. Production selects the request
 * tail by `(time.created, id)`, so whether two messages land in the SAME millisecond changes which
 * message wins the tail — and with an id-less or zero-part candidate that difference decided
 * between a green run and a withheld queue. The suite was therefore sampling wall-clock luck.
 *
 * Run the suite under BOTH modes. A fixture that is genuinely deterministic passes under each:
 *
 *   ICM_CLOCK=constant  every call returns the same instant  -> every message ties
 *   ICM_CLOCK=tick      every call advances one millisecond  -> every message differs
 *
 * `constant` alone is not sufficient acceptance: it is the lucky case the old fixtures depended
 * on. `tick` is the one that used to fail, and it is the one that proves the fix.
 */

const mode = process.env.ICM_CLOCK ?? "constant"
let now = 1_700_000_000_000

if (mode === "tick") {
    Date.now = () => now++
} else {
    Date.now = () => now
}
