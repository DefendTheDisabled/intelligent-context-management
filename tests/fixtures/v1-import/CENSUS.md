# v1 sidecar writer census, 2026-10-03 to 2026-11-08
Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T19:14-06:00
Edited by: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:06-06:00 - historical v6 records: S14-S16

Scope: canonical `feature/acf-optimization` (HEAD `7e205dda`, whose `lib/` equals `92e6c4f`).
A *writer shape* is what `snapshotPersistedSessionState` + `serializeCandidateV7` put on disk:
the envelope keys, and the graph / output-stream / region / stats / binding shapes inside it.
Method: `git log` / `git diff` over `lib/state/persistence.ts`, `output-authority-transaction-candidate.ts`,
`output-authority-candidate-graph.ts`, `migration.ts`, `compress-journal.ts`, `ordinary-counter-epoch.ts`,
`reading-provenance.ts`, `types.ts`, `messages/async-task-return.ts`, `lib/accounting/removal-guard.ts`;
then confirmed on generated fixtures (S1, S3, S7 at all three pins).

`PERSISTED_VERSION` is 7 for the whole window (bumped at `74b40952`, 2026-09-05). The envelope
keys, the graph serializer and the region revision/evidence shapes do not change in the window.

| Commit (first-parent date) | What changed for the writer | Separate shape? |
|---|---|---|
| `ce0e4ef2`..`ef622ebc` (first-parent tips from 2026-10-01; current until `aad5a65d`, 2026-10-03T12:40-05:00; CP-ctx-069 touched no `lib/state` file) | Under modern ordinary arithmetic the snapshot omits `accumulationAnchor` and `contextAwareness.postManagementBaseline` (CP-ctx-053 §7.6 gate). | **Yes, but not pinned** - see note 1. |
| `d2d3d133` (CP-ctx-068 lane 4; reaches first-parent via merge `aad5a65d` 2026-10-03T12:40, whose writer files are identical) | CP-ctx-068 R2 (`b4dacbd6`): the *effective* anchor and the HOLD baseline are saved on every currency route. Epochs carry `structureRevision` `structure-v1`, so an unregistered (legacy-body) route is legacy arithmetic: `stats` written flat (`...sessionState.stats`, no `epochTotals`). | **Yes** - pin `d2d3d133`. |
| `e44a2837` (CP-ctx-065 accounting merge, 2026-10-06T08:17; introduced at `da0b2657`) | New epochs default to `structure-v3-guarded-reasoning` (`GUARDED_STRUCTURE_REVISION`). This changes the `ordinaryCounterEpoch`, `acceptedReadingBinding`-paired epoch, `stats.counterEpoch` and `stats.epochTotals` key strings, and makes even a legacy-body route *modern* arithmetic, so `stats` is written as zeroed top-level counters plus `epochTotals`. An active HOLD keeps its historical revision (`0cd3dd19`). New `SessionState` fields (`requestContext`, `noticeDelivery`, `resetCarrier`, `removalGuard`, ...) are process-local; the snapshot picks fields explicitly, so none reaches disk. | **Yes** - covered by pin `54e39f4`. |
| `82c3bbb9` (CP-ctx-072 Part F, 2026-10-19) | The `icm` state folder is created `0o700`. File mode only. | No. |
| `54e39f49` (CP-ctx-073, 2026-10-25) | Retires `managementEntryTokenCount`, never persisted. | No (same shape as `e44a2837`). |
| `92e6c4f4` (CP-ctx-077/079 merge, 2026-10-27) | No `lib/state` or `lib/accounting` change since `54e39f49` except `reset-eligibility.ts` behaviour; CP-ctx-077 placeholders add no saved field. `7e205dda` is CHANGELOG-only. | No - pin `92e6c4f` retained. |

**Result.** Two distinct v7 writer shapes are current from the first pin to the window's end:
`d2d3d133` (2026-10-03 to 2026-10-06) and the CP-ctx-065 shape (`54e39f4` = `92e6c4f`). The three
working-list pins cover both; none is added and none dropped. Observed on the fixtures: the
`54e39f49` and `92e6c4f4` sidecars are byte-identical for S1, S3 and S7; `d2d3d133` differs in
S1 and S7 (epoch revision, stats layout, and the HOLD/anchor arithmetic built on them) and is
identical in S3 (a converted v3 session carries no epoch or binding).

**Note 1 - the pre-CP-ctx-068 edge shape.** This writer (last first-parent tip `ef622ebc`) was
current for the first 12.7 hours of 2026-10-03. Its files are the `d2d3d133` shape minus two optional keys
under modern arithmetic; every later loader reads their absence as "no anchor / no HOLD". It
precedes all three pins and the promised Oct 11 - Nov 8 window, so it gets no fixture; add a pin
only if a real sidecar of that age must be supported.

**Note 2 - the v3 writer.** S3/S3b start from a v3 file written by `f864e26c` (2026-08-24, the last
`PERSISTED_VERSION = 3` writer before `a28a51aa`'s v3->v4 migration), driven by that commit's own
compress and execute-management tools. It is outside the window by design: it is the best-effort
input the window's loaders convert.

## M3e producers: chat receipts (S12) and the R4 restart repair (S13)

Checked with `git show`/`git grep` at each v7 pin, then confirmed by generating S12 and S13 at all
three.

| Producer or rule | `d2d3d133` | `54e39f49` | `92e6c4f4` |
|---|---|---|---|
| Chat receipts: `lib/ui/notification.ts` `send{Prune,Compress,Distill,Execute}Notification` -> `sendIgnoredMessage` -> `client.session.prompt({ path: { id }, body: { noReply: true, agent, model, variant, parts: [{ type: "text", text, ignored: true }] } })` | yes | yes | yes |
| Config defaults `manageNotification: "detailed"`, `manageNotificationType: "chat"` (receipts on) | yes | yes | yes |
| Execute receipt gains a `continuity: ~N` line when `continuity` is given | no | yes | yes |
| Compress `resolveRange` skips a user message whose parts are all ignored (`isVisibleHostUserMessage`, `compress-utils.ts` 290/359; 299/368 at `92e6c4f4`) | yes | yes | yes |
| CP-ctx-068 R4 in `restoreFromPersistence` (`state.ts` 804-836; 820-852 at the later two) | yes | yes | yes |

S12's executes pass no `continuity`, so its receipt texts are identical at all three pins. Its
rows differ only at `d2d3d133` (two staging-tool outputs with different projection percentages);
its `54e39f49` and `92e6c4f4` sidecars are byte-identical, `d2d3d133`'s differs in the writer shape
above. S13's rows are identical at all three pins; its sidecars follow the same split.

**What v1 does with a receipt inside a compress range.** A receipt between the start and end of an
exact compress is in none of that record's sets (selected, removable, omitted, retained), is not in
the pin's view's `omittedMessageIds`, and still carries a v1 message number: S12's oracle `refs`
number all six receipts at every pin.

**Receipt shape in storage.** Each receipt is a standalone user message holding the body's one
ignored text part (`agent` and `model` from the body). It is timed inside the tool call whose producer
wrote it, and it parents the next assistant message, because the host's `MessageV2.latest` picks the
latest non-notice user message (acf-main `f92dc8607a`).

## Historical v6 records (S14 v6-records, S15 v6-mixed, S16 v6-preserve)

A v6 sidecar (`PERSISTED_VERSION = 6`, writers `9b1b0490` 2026-08-27 to `74b40952` 2026-09-05)
that a window build loaded is upgraded in memory and, at the next save, re-saved as v7 with each v6
exact record kept in its frozen form, `{kind:"recorded-v6-exact-compress", record}`, and its induced
output revisions below a `historicalOutputPrefix: "recorded-v6"` migration floor. All three pins
do this (confirmed by generating S14 at each). S14/S15 start from a v6 file written by `a69608d2`
(the producer `tests/cp054-source-overlay.mjs` pins) through its own compress, promote and
execute-management tools: b1 has a two-run D around a configured-protected message, b2 replaces b1
(D strictly inside O), b3 removes a message with a tool output. The v6 writer's old flat compress
folding also pruned the held message's sibling output; the upgrade makes that a migration-barrier
revision, which v1 presents (`journal-prune` in the oracle). S15 then resumes on the pin and adds a
current exact record consuming v6 b3 and a current block-removal of v6 b2.

**Reachability, from source.** `compressDraftFor` writes `preserveEvidence.reason: "authored-preserve"`
(checked at `0fd5ce8e`, `9b1b0490`, `74b40952^`; `git log -S configured-protection` finds no commit
adding another producer to `staged-queue.ts` or `bind.ts` in the v6 era). At `9b1b0490` and `a69608d2`
it keeps a preserved parent retained only when that parent was itself selected, and
`tests/cp054-historical-production.test.ts` records that the pinned producer's compound preserve fails.
So `configured-protection` evidence was never written, and a v6 record with retained parents or
induced outputs is admitted by the v6 grammar but probably never produced (not checked at every
v6-era commit). S16 is a frozen bind-contract witness for those shapes (S14's file with b1
and b3 re-stated and resealed by the v6 writer's own `recomputeRecordIntegrity`), not history.
