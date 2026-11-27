# CP-ctx-088: which part shape each reader sees (session_part vs inline)
Author: Partner-Opus (ses_e0d0e1e03ffeo6yIYV64g0SqjH) 2026-11-20T11:45-06:00, for the ICM v2 port Principal's question of Nov 20

**Question.** At this Core, `session_part` is empty for the rows Core writes, and tool parts stay inline in
`session_message.data.content`. Did any CP-088 gate or measurement use a reader that sees only `session_part`, and so
pass on nothing?

**Answer: no.** Every CP-088 reader reads the inline shape, and every store it read has the applied compress inputs inline.

- **Native gates.** `harness.ts` `toolParts`/`tool` (used by `storedInputs`, G6, S1 and G5) and `a6-predicate.ts` read
  `session_message.data.content`. The wire checks read the fake's recorded request bodies; ICM records come from
  `_acf_context_record`. `runs-census.ts` over all 27 run databases under the run root (`runs\*\opencode.db`) found
  `session_part` = 0 in every one. Every session in every run has inline tool parts, including completed compress calls
  whose raw `content.summary` is present:
  - `pkt-g6`: 2 completed raw-summary compress parts in its 1 session; `pkt-g4r`: 12 completed of 20 raw-summary
    compress parts (the rest are refused controls) across 4 sessions;
  - `r9-g1` 8; `r9-s1` 8; `r9-g4` 12 completed of 24; `r9-g4floor` 6; `r9-g5`/`-control`/`-upgrade` 14 each; `r9-m1` 9;
  - the `final-*`, `dd644-*`, `g4-4` and `g5-1*` runs have the same pattern.

  So `storedInputs` compared non-empty lists. A missing part would make `run.tool(...)` undefined, and the dependent G6
  and S1 checks fail rather than pass.
- **Field instrument and daily safety scan** (`measure.ts` r6, CP evidence). `loadWindow`/`toolsOf` read
  `session_message.data.content`. Exposure reads ICM's snapshot request JSON, not database parts. `live-census.ts` on the
  live daily DB, read-only, Nov 20 ~17:45Z:
  - `session_part` count **0**, so the live DB holds one shape only.
  - Imported v1 assistant rows are also inline. A bounded sample of 300 rows, all carrying `metadata.acf.importedV1`,
    held 425 inline tool parts. `measure.ts` excludes imported rows by design.
  - Since the before-arm start (2026-11-20T16:01:54Z): 42 native rows with management calls, 39 inline compress parts
    (23 completed), all 39 with their raw `content.summary`, and 3 inline extract-distill parts.
  - Its positive control remains G8's: 5/5 known applied near-stubs matched identity-exactly from these inline parts.

**Not a CP-088 gate, but relevant to A6.** `testing/icm3-a6/walk-driver.ts` (on common and this branch) reads only
`session_part` (`inputItem`). Its `witness` would fail loudly at this Core, not pass, and no CP-088 gate ran it. The A6
harness actually in use, `testing/icm3-a6final/fixture/walk-driver.ts` on `agent/icm3-a6final`, reads both shapes.
However, its `cp077.later-wire-placeholder` gate (`:905–906`) still expects the CP-083 compress stub. It will fail on a
CP-088 packet until it takes C1's predicate.
