# D3 harness-only work: timer drain and plants, decoded-row heap, matched v1 cold (2026-11-07)
Author: Partner-Opus 2026-11-07T08:25-06:00

## Matched v1 cold first request
- **Setup:** v1 is ICM at canonical 7e205dda, the real plugin from an owned git archive under Bun 1.4.2, through the replayed sidecar state of the same content.
- **Method:** each run is a new process (a true cold start), two steps (`plans/v1cold-<label>.json`), three runs per label.
- **Claim:** host-queue-1#1868, timing, granted 2026-11-07T08:14:59-06:00, released 08:21. Background CPU 1-15% before each run; ledger `v1cold.ndjson`.

The first request (ms, median of three; the three runs in brackets):

| Session | Rows | Stored MB | v1 transform + system + params | v1 `chat.message` (user-turn enrollment) | Total on a user-turn first request |
|---|---|---|---|---|---|
| g1k | 1,021 | 38.8 | **135** (135/141/134) | 120 | **259** |
| g5k | 5,093 | 194.5 | **247** (252/245/247) | 445 | **697** |
| g20k | 20,319 | 776.7 | **530** (541/502/530) | 1,821 | **2,350** |
| P50 4.4K, 68 intervals (`ses_a4_p50_0`) | 4,439 | 43.5 | **155** (160/155/148) | 175 | **332** |
| P50 4.4K, 250 intervals (`ses_a4_p50_1`) | 4,436 | 43.5 | **217** (219/217/209) | 173 | **390** |
| P50 20K (`ses_a4_p50_9`) | 19,935 | 195.7 | **438** (423/438/445) | 702 | **1,140** |

- **Which comparator:** `chat.message` runs only when the first request carries a user message; a resumed tool loop has none. ICM 3.x has no separate enrollment hook, so its first-request figure already includes everything. For ICM's cold first request on a user turn, the like-for-like v1 figure is the total; for a continuation step it is the transform figure.
- **A4 comparison:** A4's v1 cold (138 / 200 / 525 at g1k/g5k/g20k) was the transform figure and agrees at 1K and 20K. g5k differs (247 now against 200), from A4's older replay.
- **Side finding about v1's next step:** v1's warm next step at P50 4.4K is 639-661 ms, more than its cold first request. It is an unattributed lead, not established: a v1 tool-cache recache at about 4.4K tool parts against its 1,000-entry cache is the likely cause.

## Decoded-row heap (recheck ff3edd5f section 5)
- **Method:** `core/heap-decoded.ts`, run in the Core b31/15a7 venue. The rows come from Core's own decode (`session/history.ts` `decodeMessageRowSync`; `time.created` is a date-time object) and go through ICM's production `rowIndexEntry`. Heap is measured after a forced GC, with the decoded rows released. Output in `heap-decoded.ndjson`.

| Session | Rows | Real B/row | Estimate B/row | Estimate/real |
|---|---|---|---|---|
| g1k (first in its process) | 1,020 | 2,080 | 1,040 | 0.50 |
| g5k (first in its process) | 5,103 | 1,400 | 1,039 | 0.74 |
| g20k (first in its process) | 20,367 | 1,291 | 1,040 | 0.81 |
| P50 20K (first in its process) | 19,959 | 1,299 | 1,045 | 0.80 |
| P50 4.4K (second) | 4,444 | 1,174 | 1,043 | 0.89 |
| P50 4.4K (third) | 4,439 | 1,209 | 1,044 | 0.86 |

- **Per-row cost:** decoded rows cost about 1,170-1,250 B a row, plus a fixed overhead of about 0.7-1 MB for the first index in a process. JSON-parsed rows gave 1,017-1,064 B a row (D4).
- **The budget under-counts:** the budget's estimate counts 11-26% less than the real heap at 4.4K rows and above.
- **Worst case:** all 50 P50 sessions managing at once would hold about 350 MB of real heap against the 256 MiB budget.
- **Recalibrating the estimate** is a lib change, so it waits for the recheck.

## Timer drain and calibration plants (recheck section 5)
**Mechanics** (`core/a4-icm.test.ts`):
- Every own hook promise is tracked from call to settlement. Each log entry records:
  - `rejected`;
  - `overlap`: same-hook, same-session promises already in flight;
  - `afterReady`: settled after its request was ready;
  - `afterEnd`: settled after the measured program ended;
  - `phantom`.
- `ownAtEnd` lists what was in flight when the measured program ended.
- `ownDrain` reports what was outstanding after the plugin teardown, a bounded 30 s wait, `forced`, and `normal`.
- `own*` totals are inclusive elapsed time, not CPU.

**Plants** (`A4_OWN_PLANT`; batch step `own-<kind>-<hook>-<value>`):

| Plant | Expected | Observed at g20k (`owncal`, CPU 1-7%) | Observed at g1k (`ownsmoke`) |
|---|---|---|---|
| none | own = Core-waited where Core waits for the result; drain normal | drain normal, 0 outstanding; teardown 853 ms | drain normal, 0 outstanding |
| `late:preRender:2000` | own ≈ real + 2,000; Core stops waiting at its 50 ms budget; settles after ready | own p50 2,543 against Core-waited 50.6; 48/50 after ready; overlapping 46 | own p50 2,023 against 51.2; 50/50 after ready; **7 still in flight at program end, drained in 1,737 ms at teardown, normal** |
| `reject:prepared:5` | one rejected entry, about real + 10 ms | 1 rejected, max 29.0 | 1 rejected, max 11.0 |
| `overlap:session.context:300` | 50 phantom entries beside 50 real, recorded separately | phantom 50, overlapping 48 | phantom 50, overlapping 92 |

**Readings:**
- **20K cold preRender:** ICM's own promise takes 2,565 ms against about 118 ms Core-waited, so it continues past Core's wait. It still settles before the request is ready, because the context hook waits for the cold preparation. So it is a continuation inside the request, not a spill-over past ready, in this single-session run.
- **The two preRender figures differ at p95:** the Core-waited timer (about 112-128 ms) exceeds the own p95 (about 34 ms). The Core-side span includes Core's own work around the call, so the two figures are reported side by side.
