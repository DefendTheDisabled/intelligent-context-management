import { test } from "node:test"
import { witnessNoCompactionWarning } from "./native-compaction-warning-fixture"

/** The 3.x "auto-compaction must be disabled" operator warning is retired: native compaction is off in every
 * accepted session, so there is no setup error to report. The held-promise, failure-containment and stale-facts
 * port controls tested that warning's delivery mechanism and went with it. */
test("compaction warning retired: observed capacity.auto:true and the legacy setup key send no operator message", async () => {
    await witnessNoCompactionWarning()
})
