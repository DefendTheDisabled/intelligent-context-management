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
