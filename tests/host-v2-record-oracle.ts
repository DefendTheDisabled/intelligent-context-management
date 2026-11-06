// Author: Partner-Opus 2026-11-06T01:10-06:00
// The strict ordinary-v1 graph read, a test oracle: malformed topology is never silently projected
// here. Moved out of lib/host/v2/records/read.ts (necessity N5), where nothing in 3.x called it.
import { certifyRecords } from "../lib/host/v2/records/read"

type Args = Parameters<typeof certifyRecords>

export function readRecordGraph(view: Args[0], mapped: Args[1], highWater = 0, entries: Args[3] = view.records) {
    return certifyRecords(view, mapped, highWater, entries, "strict")
}
