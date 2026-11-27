# CP-ctx-088 native gates: G6, G1 (with T-1/S1), G4 (with the T-8 floor), G5, and the M1 outage probe
Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T08:26-06:00, for Partner-Opus (ses_e0d0e1e03ffeo6yIYV64g0SqjH)

**Bottom line.** Every gate that can be established without a real provider passes on Core 4b0419e201 with loopback
fakes: G6 17/17, G1 173/173, G1/T-1 literal JSON (review S1) 57/57, G4 100/100, the T-8 near-limit floor 20/20,
G5 179/179 and the M1 probe 4/4. No defect was found in the candidate's C1/C3 code. What stays open is the risk the
CP names (CP §5.3, §13): whether a real backend accepts history carrying an edited, successful call. That needs real
accounts and waits for Sean's G0. The other untested items are listed at the end.

The candidate is `agent/icm3-appliedas` at `4a96cf9a` (runtime code identical to `be6f34f2` and to the docs-only tip
`ecd5d269`; `lib/` differs from common `72dc3f5d` only in `lib/messages/active-representation.ts`). Rollback and
CP-083 control: packet `41ff6da0`. Final evidence runs: labels `final-*`, 2026-11-20 14:20–14:23 UTC, one after
another on this harness. Each `<gate>.json` here is that run's full `result.json`; `index.json` lists builds and
verdicts. All data is fixture-only: synthetic files and summaries, loopback fakes, no credentials, no real DB.

## Builds
| What | Identity |
|---|---|
| Core | `4b0419e20180f708193f01b77ee6dd73eb69427b`, extracted by `git archive` (excluding `.env*`, `.npmrc`, `auth.json`) to `C:\ai-work\testing\_test-runs\icm3-appliedas\core-4b0419e2`; archive sha256 `8a88b616…0114`, 10,859 entries; frozen-lockfile install, lock hashes unchanged. Read through git objects only: no checkout, branch or reset of `opencode_main`. |
| Candidate packet | `packet-4a96cf9a` from `4a96cf9a3714143f9fb01f0cfbb559044214ba5a`, built in a clean clone (`prepare/build-candidate.ps1`); `verify-packet` 9/9; manifest `6fb78930…e554e`; external seal `554de628…bd54b`; server.js `ce20985d…`. |
| Same code, earlier commit | `packet-be6f34f2` (manifest `c685e748…f370`, seal `37fe2849…6568`): server.js byte-identical to 4a96cf9a's. Built to validate the builder, not used by a gate. |
| Rollback / control | `packet-41ff6da0` (`41ff6da0c7b50071f42420aefb98c9d77501abb2`), copied read-only from the a6final venue after checking it against its own receipt and seal; manifest `9176b3d4…d0d3`, seal `b744137b…cbff`. The a6final venue was never run against. |
| Fault variants (M1 only) | `packet-41ff6da0-nodeepseek`, `packet-4a96cf9a-nodeepseek`: the sealed packet minus `assets/deepseek-v4-pro/deepseek-v4-pro.bpec.zst`, server.js identical. Test-only. |

## Harness
`fake-provider.ts` is one loopback server speaking OpenAI-compatible chat (`/v1/chat/completions`), Anthropic Messages
(`/v1/messages`), OpenAI Responses (SSE, plus a WebSocket on `/v1/responses` with real `previous_response_id`
continuation), and native Gemini (`/v1beta/models/<id>:streamGenerateContent`). It records every request body before
parsing, can reject requests that carry an applied C1-shaped call, and can refuse requests over a token budget.
`network-guard.ts` is preloaded into every process. It allows only `127.0.0.1` and calibrates itself against blocked
hosts. `harness.ts` builds a constructed environment per run (home, XDG roots, config, DB inside the run directory) and
drives Core's real HTTP API: sessions, prompts, model switch, revert, location reload. `wire.ts` reads calls and results
per protocol. `gates.ts` holds the gates.

Routes (all to the fake): `opencode-go/deepseek-v4.1-flash` (openai-compatible chat), `anthropic/claude-opus-5-5`,
`openai/gpt-6.2-sol` (Responses over Core's session WebSocket), `google/gemini-3.8-pro`.

The fixture, on every route: read three files; enter management; compress Q (long summary, qualifies), compress N
(`"Done."`, never qualifies), optionally E (38 characters: qualifies under C1, not under CP-083), extract-distill D;
execute. Controls are the T-6 copy (`content` without `summary`, top-level `applied_as`) and the CP-083 guard copy.

Run: `cd testing/icm3-appliedas; $env:FX_GUARD_LOG=<run root>\driver-guard.jsonl;`
`bun --no-env-file --preload=./network-guard.ts gates.ts <g6|g1|s1|g4|g4floor|g5|m1> <label>`.
**Rerun on a new ICM tip** (the M1 fix): `prepare\build-candidate.ps1 -Commit <40-hex>`, then set
`$env:FX_CANDIDATE=<40-hex>` and run the gates. Every packet is checked against its receipt's commit at startup. Then
`bun collect-evidence.ts <label prefix>`.

## Results
### G6 (`final-g6`): PASS 17/17, chat route
- **T-6.** The compress call without `summary` is refused by Core's schema validation with the pinned text:
  `Invalid arguments for tool "compress":\n- content.summary: Invalid input: expected string, received undefined\n\nArguments provided:\n{… "applied_as": "b1" …}\n\nUpdate the arguments and call the tool again.`
  The stored part is `error`, with its raw input. `icm-cmd queue-clear` answers `Queue is already empty.`, so nothing
  was staged.
- **T-4.** A compress call carrying top-level `applied_as:"b99"` plus a real summary passes Core's decode and stages
  (`Queued compress …`). The stored input keeps `applied_as` first. After execute, the first request shows
  `{"topic":…,"content":{"startId":…,"endId":…},"applied_as":"b1"}`: one `applied_as`, the real block, last.

### G1 (`final-g1`): PASS 173/173; one Core generation, candidate packet
- **Per route** (chat, Anthropic, Responses, Gemini; each executed 3 ops):
  - the shape appears at the first preparation after execute;
  - Q's bytes on the wire are exactly `{"topic":"FX qualifying range","content":{"startId":L,"endId":L},"applied_as":"b1"}`, as a string in chat `function.arguments` and Responses `function_call.arguments`, and as an object in Anthropic `tool_use.input` and Gemini `functionCall.args`;
  - N stays raw byte-for-byte;
  - each Q and N result follows its call, keeps its ID and is not errored, and Responses item IDs pair (`fc_fx_n` ↔ `call_fx_n`);
  - D shows the CP-083 distill stub;
  - the T-6 call stays raw with its errored result (Anthropic `is_error:true`);
  - the replaced ranges are gone;
  - a second preparation is byte-stable;
  - opposite control: the live invalid input is refused with the pinned text, and nothing is staged.
- **Responses, full then incremental.** n44–45 are incremental. n46 is the first shaped request, a full send. Its first
  differing item is index 1, a message: the application itself replaced the read range, so the cause here is combined.
  n47 is incremental on `resp_fx_46` and carries the shaped Q in the reconstructed input; the delta frame excludes
  history.
- **Route switch** (the chat session moved to each protocol, then back):
  - Anthropic and Gemini are shaped at once (n66, n72).
  - Responses: n68 full and raw, n69 incremental and raw, then n70 full and shaped. **This isolates the C1 cause:** the first item that differs from n69's input is Q's `function_call` (index 16, `call_fx_8`). n71 is incremental on `resp_fx_70`, with the history excluded from the delta.
  - Back on chat: two raw preparations, then shaped.
  - Only the raw or the shaped form is ever shown.
- **Undo** (revert of the execute turn): Q and D are raw from the first preparation and stay stable over four.
- **Incremental enablement, for the record.** Continuation happens only on Core's Responses WebSocket channel, needs the
  previous response ID, and needs the new input to start with the previous input plus output (`open-responses-continuation.ts`).
  Core's OpenAI plugin defaults the transport to `websocket`; the fake implements the channel and reconstructs inputs.

### G1/T-1, review S1 (`final-s1`): PASS 57/57, all four routes
- **Inputs.** Raw Q input: `{"applied_as":"b99","topic":"FX S1 literal range","content":{"startId":L,"endId":L,"summary":<long>,"note":"FX extra content key, kept verbatim"}}`.
  N is staged first, so Q's product is block **b2**. The expected bytes take the block from Q's own `exact-compress`
  carrier record (`meta.authored.callId` = Q's call ID, `blockId` 2):
  `{"topic":"FX S1 literal range","content":{"startId":L,"endId":L,"note":"FX extra content key, kept verbatim"},"applied_as":"b2"}`.
- **Exact string equality on every route, at:**
  1. the live `tool.input` replace record's value. There is one record for Q, none for N, and it targets Q's stored assistant message;
  2. the prepared request Core hands the owner, as captured in ICM's context snapshot (the host-loaded history after presentation). Raw before the first shaped snapshot, exact from then on, N raw throughout;
  3. the wire, per protocol (as above). Raw, then exact, never another form. The presented `content` is an object with keys `startId, endId, note`, and the top-level keys are `topic, content, applied_as`;
  4. the untouched raw input, which equals the original arguments byte-for-byte both in the DB part and through Core's message API.
- **Calibration.** The same comparator rejects two confusable wrong expectations at all three presented views: the
  naive `b1`, and `content` without `note`.

### G4 recovery (`final-g4`): PASS 100/100, four route sessions
The history was built under `41ff6da0`: guard copy refused, T-6 copy and its echo, Q, N, E, D, `Executed: 4 ops`.
Under CP-083 it shows Q as the CP-083 stub, N raw, E raw (not eligible under CP-083), D as the CP-083 stub.
- **Upgrade to the candidate** (process restart). Q and E reach C1 at preparation 2. The C1 head masks Q's CP-083
  record through `supersedes`; the masked record stays unretired. There is one head per call.
- **Forward is a control.** Against the rejecting fake, every route is refused. The stored error is
  `provider.invalid-request` 400. On Responses, Core retried the rejected incremental send as a full send, which was
  rejected too. The CP's `rejection-check.ts` classifier reads all four as tool-input; Gemini only because the fake's
  message names `function_call`. The accepting fake is the healthy control.
- **Feature-off** (`appliedCallPlaceholders:false` published to `icm.jsonc`), with each claim reported separately:
  1. *Config published.* The already-active Location still sends the shaped history and is refused. This fault path is shown.
  2. *Location picked it up.* `POST /api/location/reload` returns in 57 ms. ICM logs `Owner registered` and a new IPC start after it, and the gated system clause is absent from the next prepared request.
  3. *Retirement done.* All 4 applied-call records are retired.
  4. *Prepared request sendable* at the first preparation after reload on all routes: raw display, ranges still replaced, products unretired, the second preparation stable.

  The guard is unchanged: the copy is refused and nothing is staged. Re-publishing `true` and reloading gives a raw,
  accepted first preparation, then the reshaped, refused second.
- **Packet rollback to 41ff6da0** (process restart). Preparation 1 is refused (Q c1, E c1); preparation 2 is refused
  (Q c1, E raw); preparation 3 is accepted (Q CP-083 stub, E raw, D CP-083, clause present). That is **3 preparations,
  2 refused requests before sendable**, on every route. Afterwards there are 8 records, 5 retired, 2 heads and 1 masked,
  with no live C1 head. The guard is unchanged.
- **Unchanged through the whole run** (T-9): stored inputs and statuses. Products are never retired, so recovery
  reverses no applied compress. Overflow projection lines are present.
- **Fault paths**, against CP §9's list:
  - a second preparation: shown;
  - an already-active Location: shown;
  - a fresh Location after reload: shown;
  - Core's own retry from incremental to full: shown;
  - timeout, CAS exhaustion and the floor-window deferral: **not induced** (see Remainders).
- **Observation on the rollback packet.** During rollback against the rejecting fake, 41ff6da0 logs 8
  `ERROR ICM row capture failed; row consumed | error=Error: ICM applied-call view revision differs from the request afterFloor=false`,
  two per session, on the two refused preparations. It reproduced in g4-4 and final-g4, and was seen in no candidate
  generation and in no accepting-fake rollback (G5).
  - Source reading: `readAppliedCallAccounting` throws when the ready-reconcile commit lands between the request's facts and capture, and `request-driver.ts` consumes the row.
  - Both files are unchanged between `72dc3f5d` and the candidate, so this is shared code, not a CP-088 change.
  - Records and outcomes stayed correct, and preparation 3 was sendable.

### T-8 near-limit floor (`final-g4floor`): PASS 20/20
- **Setup.** Route `opencode-go/deepseek-small` with a 40,000-token window, run with the candidate's C1 history and
  then with the 41ff6da0 control. The fake's over-budget refusal is calibrated first: a budget just under the current
  request gets a 400 `context_length_exceeded`.
- **The floor holds.** With budget 40,000, one turn reads four 250-line files (unmanaged estimate ~45.4K). ICM's
  overflow floor withholds each read (in-request withheld notices; overflow phase entered and exited). Every request is
  ≤ 40,000 and accepted (12.0K–16.3K).
- **Unchanged.** The display holds (candidate Q c1, E c1, D cp083; control Q cp083, E raw, D cp083), and applied-call
  records and stored inputs are unchanged. The two packets behave the same.
- **Limit.** The floor engaged before the fake's budget would have refused, so the fake never refused a floored request.

### G5 reconciler convergence (`final-g5`): PASS 179/179
- **Setup.** Six sessions were built under 41ff6da0:
  - chat ×3: QNED, QN, and ND (ND has nothing that qualifies under C1);
  - Anthropic QNED;
  - Responses QNE;
  - Gemini QND, with Q raw-`applied_as` first.

  The DB was copied byte-identically into two arms. Control stays on 41ff6da0; upgrade switches to the candidate. Each
  arm runs: walk1 (6 round-robin preparations), restart, walk2 (3), undo of one session (3), feature-off with reload
  (2), feature-on with reload (3). The upgrade arm then rolls back to 41ff6da0 (3).
- **Control.** The CP-083 display is stable and there are **0 applied-call writes** across both walks. Before the first
  shape the arms are byte-identical: each session's first request is identical once the arm folder name is normalized.
- **Upgrade.** Every qualifying call (Q in 5 sessions, E in 3) is shaped at **preparation 2**:
  - ms from Core ready: 1318–1550, round-robin. Indicative only: no host-queue claim, shared machine.
  - No-op preparations: 1 before convergence (the cold planning preparation) and 7 after. **0 writes after convergence** through walk1, the restart and walk2.
  - **Heads left in the old form: 0.**
  - Record growth is exactly one per new head (applied: 2→4, 1→2, 1→1, 2→4, 1→3, 2→3). The masked CP-083 predecessor is kept, with 0 retired. Commits are +1 per changed session.
- **Failures.** 0 rejected requests and 0 reconciler fault lines (CAS race or deferral, write rejected, unverified
  restore, pending past one attempt, row-capture or observer failures), in either arm.
- **Alarms.** preRender over-budget alarms are the known startup class and comparable between arms: control 5 over 2
  generations, upgrade 7 over 3. They hit the first cold preparation and the first Gemini preparation, 56–98 ms.
- **Restoration predicates re-qualify.**
  - *Undo:* raw at preparation 1 in both arms; Core removes the records; the masked predecessor is never revealed.
  - *Feature-off:* raw at preparation 1, one observed restoration per installed head (C1 and distill heads in the upgrade arm, CP-083 heads in control), 0 pending past one.
  - *Feature-on:* re-renders C1 (upgrade) or CP-083 (control) at preparation 2.
  - *Rollback:* CP-083 at preparation 2 or 3, with ready-reconcile restorations for E heads.
- **Token credit.** ICM's `Overflow projection` against the fake's measured `ceil(bytes/4)`; the rule is no
  underestimate above 2%.
  - C1 first shape: −48..+165 on 11.9K–14.8K requests.
  - Feature-off: −64..+184. The Gemini session is an overestimate in both arms (+1530 control, +1599 upgrade), a property of the fixture route, not of C1.
  - Feature-on: +203..+616, control alike.
  - Rollback: −57..+213. Undo: +5.
  - Per-session ranges, control against upgrade, are nearly identical.
  - The build's own 41ff6da0 execute transition is reported, not gated (−10.9K..+12.3K). ICM prices the removed range in its counter's currency while the fake measures synthetic hex, so this is a fixture currency gap.

### M1 counter-outage probe (`final-m1`): PASS 4/4; **M1 is not reproducible natively**
- **Why the outage takes another path.** A missing or corrupt counter asset fails its digest check at load
  (`lib/accounting/vocabulary-engine.ts`), so ICM selects another counter kind (`legacy-claude2`, token basis). That is
  the counter-change path.
- **What M1 needs instead.** M1's `basis:"character"` head needs a loaded counter that throws, or returns an unsafe
  count, at count time. A provider-free native run cannot induce that without editing ICM; the GPT reviewer's unit
  probe covers it.
- **Counter change converges in both directions:**
  - *Upgrade under outage:* C1 at preparation 2 under `legacy-claude2`. Recovery on the intact candidate retires every record at preparation 1 (raw for one preparation), then C1 under `deepseekV4ProCompact` at preparation 2, stable.
  - *Rollback under outage:* CP-083 by preparation 3. Recovery: raw, then CP-083 under the real counter, stable.
  - An Anthropic session is the control and is unaffected.

## Named untested remainders
1. **Real-backend acceptance** of a replayed successful call that lacks a schema-required field, on every route
   (CP §5.3, §13). Every fake here accepts or rejects by construction. Witness: Sean's G0.
2. **Anthropic histories with signed thinking** next to a shaped `tool_use`, and Gemini thought-signature validation.
   The fakes return no thinking blocks or signatures, and no gate asserted how Core replays unsigned Gemini calls.
3. **Responses over HTTP (SSE).** It was not exercised; Core's OpenAI default and these runs use the WebSocket.
4. **Fault paths:**
   - preRender timeout: not induced. One incidental `unavailable` in an early G5 run left the request byte-identical to the control's.
   - CAS exhaustion: not induced; 0 lines.
   - Floor-window deferral: not observed.
   - The fake never refused a floored request.

   These need ICM-side fault injection: unit tests, or a lib/ test hook.
5. **M1 at count time:** covered at unit level only. **After the fix lands,** rerun `g4`, `g5` and `m1` (and the cheap
   `g1`/`s1`) on the fixed tip with `FX_CANDIDATE`. G4's rollback recovery holds on the precondition that counting
   works at the rollback's first preparation generation.
6. **Scale and the real corpus:** six sessions on venue DBs only. Production's ~1,700 live heads were not replayed,
   which would need Sean's per-run grant for a DB copy.
7. **Counter currencies:** Gemini ran on the fixture route's `legacy-claude2`, and overflow projection used `bytelen`.
   Production routes' counters were exercised for chat (`deepseekV4ProCompact`), Anthropic (`claudeUtokV5Opus`) and
   Responses (`o200kBaseLiteral`) only.

## Incidental, unrelated to CP-088
On the first ICM load in a fresh log root, ICM's log maintenance sometimes logs `sweep aborted: ENOENT … logs\icm\context`.
It appeared with both packets and only in fresh venues.

## Rerun on 056660b0 (Revision 9), with the interim dd644c6c runs
Edited by: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T09:33-06:00

**Bottom line.** Everything rerun on `056660b0` passes, and nothing differs from the `final-*` runs except the G5
times, which are now taken under a machine claim. The new combined recovery sequence (review R2-M1) passes 82/82:
- on the candidate, feature-off retires every applied-call record, masked predecessors included, and the first
  prepared request is sendable;
- the rollback to 41ff6da0 with feature-off still loaded is sendable at its first preparation and writes nothing;
- re-enabling on 41ff6da0 shows the CP-083 form at preparation 2, without a refusal.

The 8 rollback-time ERROR lines recur in G4's rollback leg (feature-on, rejecting fake), as before. They are absent
from the new sequence. They come from pre-existing capture-path code that `056660b0` does not change.

Results are in `evidence/r9/` (labels `r9-*`, 2026-11-20 15:27–15:32 UTC) and `evidence/dd644/` (labels `dd644-*`).

### Builds
Both packets were built by `prepare\build-candidate.ps1` in a clean clone and pass `verify-packet` 9/9.

| Packet | Commit | Manifest sha256 | External seal | server.js |
|---|---|---|---|---|
| `packet-056660b0` | `056660b07d96595a06cfdf69f2ae2cd1a565d862` | `97b3e7ce2d1e8754d6ee3abbed1505a36ea8ba1608d831ede2efadc0bfe56c05` | `d092694e64cfd10381bc13e2019ee26085546cdd9c57154609487b9e566ead77` | `c9cceaa8…443f` |
| `packet-dd644c6c` (interim) | `dd644c6c740433ddee93aa36ffdf27cfd0a18e94` | `2d181b2f1aa045b6e890a334a9ff688b155f384553400b02b85c4803bf575e15` | `f9ba123e339a2b0e89da83e6d001500de28f605c228afd17322ef430d2e3a9bd` | `faec62e4…2b2e` |

### Interim on dd644c6c (superseded)
- **Passed:** g1 173/173, s1 57/57, m1 4/4. The m1 rows were identical to `final-m1`.
- **Not run:** G4 and G5. Revision 9 superseded dd644c6c before the machine claim was granted, because the claim was
  queued behind a Kopia backup claim. The claim was released unstarted.

### 056660b0 against final-* (4a96cf9a)
| Gate | final-* | r9 | Difference |
|---|---|---|---|
| G1 | 173/173 | 173/173 PASS | none |
| G1/T-1 (S1) | 57/57 | 57/57 PASS | none |
| G4 | 100/100 | 100/100 PASS | none. The rollback leg is again 3 preparations with 2 refused on every route, and again 8 row-capture ERRORs (below). |
| G4 recovery sequence (`g4r`) | — | 82/82 PASS | new |
| T-8 floor | 20/20 | 20/20 PASS | none |
| G5 | 179/179 | 179/179 PASS | see the next bullet |
| M1 probe | 4/4 | 4/4 PASS | none; same rows |

**G5 in detail.**
- Preparations, no-ops, old-form heads and record growth are identical to `final-g5`.
- Time to first shape from Core ready, ms: 1305 / 1345 / 1432 / 1479 / 1523, against 1318–1550 in `final-g5`. The
  `r9` figures were taken under host-queue claim 3991 (granted 09:29:48 CST, released after the run); `final-g5` had no
  claim.
- G4, `g4r` and the floor ran inside the same claim.

### The recovery sequence (`gates.ts` `g4r`; review R2-M1)
**The starting history.** Four route sessions are built under 41ff6da0, then upgraded to the candidate. Q's C1 head
masks its retained CP-083 predecessor (one masked record per session), and the rejecting fake refuses the history on
every route.

**1. Feature-off at the serving Location** (candidate packet). Each claim is reported separately:
1. *Config published.* `icm.jsonc` was set to `false`. The next preparation, on the already-active Location, is still
   shaped and refused, and the gated clause is still present.
2. *Location picked it up.* `POST /api/location/reload` took 37 ms. Core logged `location services reloaded` at
   15:30:46.048Z, ICM logged `Owner registered` at 15:30:46.163Z, and the clause is absent from the next prepared request.
3. *Retirement done.* All 4 applied-call records in every session are retired, including the masked CP-083
   predecessor.
4. *Sendable.* The first preparation after the reload is accepted by the rejecting fake.

Also checked: the display is raw (Q, N, E and D); products are unretired and their count is unchanged; the second
preparation is stable.

**2. Rollback to 41ff6da0 with feature-off still loaded.** This is a process restart; `icm.jsonc` stays `false`.
1. *Config published.* `false` is read back from the file.
2. *Location picked it up.* `Owner registered` appears after the restart, and the clause is absent from the first
   prepared request.
3. *Retirement done.* Every applied-call record is still retired, and the record count is unchanged: 41ff6da0 wrote
   no record.
4. *Sendable.* The first preparation is accepted by the rejecting fake.

Also checked: the display is raw; products stay; the second preparation is stable; the guard is unchanged (the
placeholder copy is refused and nothing is staged); 0 row-capture failures.

**3. Optional re-enable on 41ff6da0, with healthy counting.** `icm.jsonc` was set to `true` and the Location reloaded
in 53 ms. Preparation 1 shows the raw form with the clause back. Preparation 2 shows the CP-083 form (Q stub, E raw,
D stub). Both are accepted, because the rejecting fake refuses only C1 shapes. No C1 form appeared, and there were 0
row-capture failures.

**4. Near-limit and fault cases.**
- The T-8 floor gate passes on 056660b0 and on the 41ff6da0 control.
- Shown again: the already-active Location, the second preparation, and Core's incremental-to-full retry on Responses
  during the refusals.
- Still not induced: a preRender timeout, CAS exhaustion, and the floor-window deferral.

**Limits.**
- The sequence covers the case where counting at the rollback packet's first reconciliation is unknown. Here counting
  was healthy, and the count-time failure is not reproducible natively (M1 probe). So what is shown is that this
  route's steps do not depend on counting: retirement under feature-off, and a rollback that writes nothing.
- The packet switch is a process restart. "Feature-off still loaded" means the restarted process read `false` at
  Location setup.

### The reload route: how an active Location picked up the config
**It is a fresh Location, built by an explicit reload call. No config watcher was involved.**
1. The harness calls `POST /api/location/reload`.
2. The handler is `packages/server/src/handlers/location.ts:22-30`, which calls `LocationServiceMap.reload()`.
3. `packages/core/src/location-service-map.ts:20-36` invalidates every loaded Location (`locations.invalidate(ref)`,
   :23), builds each replacement (`locations.contextEffect(ref)`, :28-32), and logs `location services reloaded` (:35).
   In the Core log this appears as
   `timestamp=2026-11-20T15:30:46.048Z level=INFO … message="location services reloaded" count=1 http.span=…`.
4. The new Location runs ICM's setup again. ICM logs `Owner registered` and a new `ICM IPC server started`, and reads
   `icm.jsonc` (SAMS context-management:2916).

The same endpoint is behind:
- the CLI's `opencode reload` ("Reload configuration": `packages/cli/src/commands/commands.ts:533-535`, handler
  `packages/cli/src/commands/handlers/reload.ts:15`);
- the TUI keybind `location.reload` ("Reload configuration", `packages/tui/src/config/keybind.ts:63`, unbound by default).

The endpoint's own description (`packages/protocol/src/groups/location.ts:59`) says it shuts down and rebuilds every
loaded location; pending permissions and forms are cancelled; and running sessions continue with fresh services at the
next step boundary.

**What the edit alone does.** Publishing `icm.jsonc` by itself did not change the active Location before the next
preparation, which followed in under a second (g4, g4r). I did not test longer waits. Whether any Core watcher observes
`icm.jsonc` is not established; Core's config watchers observe Core's config entries
(`packages/core/src/config/plugin/location-watcher.ts`).

**For the docs:** name `opencode reload` (or `POST /api/location/reload`), or a service restart, together with the
cancellation cost above.

### Classification of the rollback-time ERROR lines (41ff6da0 source; read-only, no fix)
`ERROR ICM row capture failed; row consumed | error=Error: ICM applied-call view revision differs from the request afterFloor=false`

**Path,** in 41ff6da0's source:
1. `lib/host/v2/request-driver.ts:564`: the row `capture` runs, with `.catch(deferOrFail(...))` at :565.
2. :299, `options.reconcile`.
3. `lib/host/v2/driver-services.ts:942-945`, `reconcile`, which calls `captureFigure` (:653-660). That converts only a
   readiness decline into a deferral.
4. `lib/host/v2/accounting.ts:904-912`, `policyFigure`, which calls `kernel`.
5. :549, `inputs(slot, prep, [reading], [counter], undefined, current)`, with no view.
6. :281, `revision = view?.revision ?? facts.expectedRevision`.
7. :283, `readAppliedCallAccounting`.
8. `lib/host/v2/applied-call-restorations.ts:239-241`. Core's current view revision is not the accounting facts'
   `expectedRevision`, so it throws `IcmV2Superseded`.
9. Back in `request-driver.ts:444`, the error is not `IcmV2CaptureDeferred`, so `captureFailed` (:426-435) logs at :428.

For contrast, the floor's quote path catches the same error and returns `null`: `accounting.ts:1129-1130`.

**Trigger.**
- *Established:* the session's Core revision advanced past the accounting facts' expected revision before the row's
  figure read. In final-g4 the requests' revisions were 317, then 326, then 333 across the two failed rows.
- *Where seen:* only on 41ff6da0's rollback preparations that re-render the candidate's C1 heads while the fake refuses
  each request. That is 8 lines, 2 per session, in final-g4, g4-4 and r9-g4.
- *Where not seen:*
  - in G5's rollback (accepting fake);
  - in `g4r`'s rollback with feature-off (no reconcile writes);
  - in `g4r`'s re-enable on 41ff6da0, which made reconcile writes with accepted requests;
  - in any candidate generation.
- *Inferred, not established:* a refused request leaves no usage reading, so the accounting facts are not refreshed
  before the next row.
- *Shared code:* the capture-path files (`request-driver.ts`, `driver-services.ts`, `accounting.ts`,
  `applied-call-restorations.ts`) are identical in 41ff6da0 and 056660b0. The candidate can take the same path under
  the same conditions.

**What is lost.** `captureFailed` returns `tail: []` with `storedAttempted` and `persistAttempted` set to `true`. For
that one request:
- no ICM row notice is stored or delivered. The failed rows have no `ICM notice stored | key=prep:<id>` line, while the
  accepted rows do;
- the row's policy step is consumed: no figure is published and no phase reconcile happens for that row. The comment
  at :561-562 says "Reconcile may have spent a clock before failing… consume this row rather than double-spend on retry".

The request is still sent, and the snapshot is still written (`Prepared observed … snapshot=`). Applied-call records,
products and stored inputs are unaffected (G4's checks). The next preparations proceed, and preparation 3 was sendable.

### The A6 walk-driver predicate: it ran
`a6-predicate.ts` copies `cp077.later-wire-placeholder`'s predicate and its helpers verbatim from `dd644c6c`
`testing/icm3-a6/walk-driver.ts` (:430-446 and :130-135). It ran against r9-g4's recorded chat bodies and DB, using
Q's raw input and its `exact-compress` product. It also ran against final-g4.

| Case | Result |
|---|---|
| Recorded shaped request (n71) | **true** |
| Recorded CP-083 request (n70) | false |
| n71 changed to another block (`b2`) | false |
| n71 with `content` lacking its range | false |
| n71 with `content` missing | false |

Limits:
- Q's block is b1 in this fixture. S1 covers a non-b1 block with its own comparator.
- **Check before A6 runs on this Core:** in these Core 4b0419e201 runs `session_part` is empty for the whole DB (tool
  parts sit in `session_message.data.content`). A6's `inputItem` reads `session_part`, so my adapter built `originalC`
  from the message row. I did not establish how A6's own venue populates `session_part`.

## Final packet 51d4b171 (code review round 3)
Added by: Partner-Opus (ses_e0d0e1e03ffeo6yIYV64g0SqjH) 2026-11-20T10:10-06:00

- **Packet.** `packet-51d4b171`, built by `prepare\build-candidate.ps1` from packet source `51d4b171` (INSTALL section 0
  only, on code commit `1cbcbc90`). It has manifest `ae2edc776b9ceda2a6b25a98bbc601a2ce4ef08a41a428518773f52ea8235e0c`, external seal
  `fb09ccbb5f13ccb3c9d0fa1e5375ec8b3c963aa6199a4fd0ec8005d5fc05b7c2` and `verify-packet` 9/9. Its `server.js`
  (`c9cceaa8...`) is byte-identical to `packet-056660b0`'s, so the r9 product results above carry to it. Between those
  commits only README, INSTALL and this harness changed.
- **Harness, review R3-N1.** `g4r`'s off-leg check now requires every record captured before feature-off to exist
  with a numeric retirement revision, masked predecessors included; a missing record fails. The rollback leg requires
  the exact ID-to-retirement set feature-off produced, with nothing added, lost or changed. The rollback packet's
  row-capture count is labelled report-only.
- **G6 on the final packet** (`pkt-g6`): **PASS 17/17**, chat route, no remaining processes. This attaches a final-packet
  G6 receipt (review R3-S1); `final-g6` ran on `4a96cf9a`.
- **The recovery sequence on the final packet** (`pkt-g4r`, rollback packet `41ff6da0`): **PASS 82/82** with the strict
  checks, all four routes. Per session, 4 of 4 records were captured before feature-off, 4 retired, 0 missing; the masked
  predecessor was retired at revision 192. After the rollback with feature-off kept, 4 records, 0 live, 0 added, lost
  or changed. Row-capture failures: 0 on the off leg (gated), 0 on rollback and re-enable (report-only).
- **Scope (review R3-S1).** This is the tested sequence under healthy counting, with loopback fakes. It shows feature-off
  retirement, sendability and rollback with feature-off kept. Retirement while counts fail rests on the code reviewer's
  unit-level C0 probe, not on this run. The combined near-limit case (enlarged raw inputs at the ceiling during
  recovery), induced timeout, CAS exhaustion and floor-window faults, signed thinking, SSE and real backends stay open.
  No ISC claim was taken: neither run measures timing.
- Evidence: `evidence\pkt\` (`g6.json`, `g4r.json`, `index.json`).
