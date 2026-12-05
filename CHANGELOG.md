# Changelog

All notable changes to ICM (Intelligent Context Management) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases from 3.0.0 on carry
version numbers; earlier entries, from development before the first release, are organized by date or
development session.

---

## [3.3.0-trial.4] - trial build, not released

3.3.0-trial.3 with one change. It is made ready for acf-opencode's owner takeover, by which another
context-management plugin can take over a session ICM handed to native compaction, and ICM can take one over from
another plugin (CP-ctx-103; acf-opencode's CP-ocp-097 §17.54). It runs on acf-opencode builds with and without
owner takeover. ICM's system prompt, tool descriptions, model tool schemas, the text of its notices and the
configuration schema are unchanged from trial.3.

### Owner takeover (CP-ctx-103)

- **A session another plugin took over.** Where ICM is loaded in another project, for example one the session
  was moved out of, it could still hold its earlier state for such a session. ICM now checks the session's
  current owner before using that state, and sets the state aside when another plugin holds the session or when
  the session was taken over since ICM's state began, ICM's own taking-back elsewhere included. It adds nothing
  to the session's requests; its management tools answer that ICM is not managing the session; a state write
  already under way, which OpenCode refuses because its base is out of date, writes nothing rather than reading
  the other plugin's state; an `icm-cmd init-management` or `reset` begun before writes nothing in the later
  tenure; and `icm-cmd context-status` and `enumerate` answer that ICM has no state for the session, as they now
  also do once ICM has handed the session to native compaction. Before, only a handover to native compaction was
  recognized, and an owner that had taken the session over after the handover was not.
- **A session ICM took over.** ICM starts afresh from the takeover. The earlier owner's records and accounting
  stay in the session's history and are left out of ICM's management and accounting, also after an undo that
  removes the handover boundary. Message IDs are unchanged, and ICM's new block numbers continue after any
  earlier ones, including ICM's own from before the other plugin.
- **A session handed back and returned.** When ICM hands a session to native compaction and later takes it back,
  ICM continues that new enrollment from what it saved: its records and block numbering continue, while an open
  management phase, its staged queue and promotions do not carry over, as when a phase closes. This now holds
  however the return is first noticed, including when another ICM process handled it first.
- **Work under way when ICM's hold on a session ends.** OpenCode settles which plugin holds a session as it starts
  preparing each request. Between two requests the hold can end and resume: a subagent switched to an agent listed
  in `disabledAgents` is handed to native compaction and returned when it switches back, and ICM in another project
  can handle a session moved there and back. Work ICM began before such a change now changes nothing that belongs
  to what follows: it publishes no request facts over a newer request's (which could choose the wrong mode for that
  request), sends no notifications about its write to ICM's next state for the session, removes no recovery check
  made after it, and pairs no saved correction with a later enrollment's state. When a request's preparation would
  wait behind ICM's own management work, ICM first checks whether OpenCode returned the session to it since; if so it
  prepares that request on a fresh state, so the request keeps ICM's figure, its system prompt and its overflow floor,
  a late one after a provider rejection included. A return ICM first notices only while counting a request, which
  OpenCode's own order does not produce within one project, gives that request no ICM figure or overflow floor; the
  next request is prepared afresh. An overflow floor's result from an ICM state that has since ended warns no later
  request. ICM's tests fail on a new per-session holder of the common kinds that ICM's inventory has not classified.
- **After a failed preparation.** ICM adds its fallback system text only while OpenCode shows ICM managing the
  session and the plugin is still running; for a session handed over or taken over, it adds nothing.
- **Block numbers.** ICM's new block numbers continue after the highest number on any record the session keeps,
  another plugin's included, so a number is not reused while its record survives.
- **Documentation.** Switching to another context-management plugin requires removing ICM's entry: a disabled ICM
  still holds the project's context-management plugin place.

## [3.3.0-trial.3] - trial build, not released

3.3.0-trial.2 with one change (CP-ctx-094 C-2). ICM's system prompt, tool descriptions, model tool schemas, the
text of its notices and the configuration schema are unchanged from trial.2.

### The status figure after an applying execute-management (CP-ctx-094 C-2)

- Under stored notice delivery (compact mode and every model whose route refuses request-only content) ICM writes
  its status line while preparing a request, and OpenCode first shows it after that request's response. When that
  response's own `execute-management` applied a queue, the line described the context before the application but
  appeared after the execute result, where it read as what the application left. In the daily home, 18 of 250
  applications from December 3 to 4 were followed by such a figure; 14 of them were the bare figure alone, 12 of
  those more than 5% too high (median about 74K tokens). On an acf-opencode build with `session.withdrawNotice`
  (CP-ocp-124), `execute-management` now withdraws that bare line, while it still waits, before the tool returns,
  and the withdrawn line is never shown; ICM's next status, composed after the application, follows one request
  later as before. Only a stored line holding the bare figure is withdrawn: a notice with anything else in it,
  such as a threshold sentence or the phase indicator, is kept whole, as is a line ICM still holds as evidence
  for a notice's first sight. Only the simple case is withdrawn: a line whose storing had finished before the
  execute began applying, written once. A line still being stored then, or one whose key is written again, is
  kept, so a current figure is never withdrawn; in the daily home all 14 of those lines matched the simple case's
  observable timing (one write, stored before the execute started), though whether each was eligible and withdrawn
  was not measured. A write of a line's key made while it is being withdrawn waits for the withdrawal and is then
  admitted anew and shown, unless the session's ICM state was replaced meanwhile, when that draft is dropped. A
  staging step's figure, a notice sent with the request rather than stored, and the overflow floor's notices are
  unchanged. On a build without the call there is no withdrawal (the receipt correction below still applies). If
  OpenCode stops after the application and before the
  withdrawal is acknowledged, if the session's ICM state is replaced between the application and the withdrawal (a
  hand-over or re-enrollment), or if stores of the line overlap the execute, the old line can still show once.
- When two stores of one notice key overlap, one store's trim of ICM's receipt record no longer drops the receipt
  the other store is about to name as a notice's first-sight evidence; before, the phase could stay open after
  that notice was shown. This affected builds without `session.withdrawNotice` too.

## [3.3.0-trial.2] - trial build, not released

3.3.0-trial.1 with one change to how ICM prepares each request (CP-ctx-102). ICM's system prompt, tool
descriptions, model tool schemas and notices and the configuration schema are unchanged from trial.1.

### Request preparation with a model configured under an alias (CP-ctx-102)

- Before each request ICM checks whether the counter it chose for the session's last measured response still
  holds; when it can prove that it does, it reuses its earlier choice instead of rebuilding it from the session's
  stored history. For a model configured under a name other than its API model ID (for example `opus-5-5` for
  `claude-opus-5-5`), that proof could never pass, so ICM rebuilt the choice on every request, reading the whole
  stored history twice. In long sessions this made each request wait: about 430 ms at 25,000 stored rows. ICM
  now proves it with the exact model identity the rebuild itself would use, so these sessions reuse their choice
  as other models already did. The choice is the same either way; only the time to reach it changes. After a
  restart, the first requests still rebuild, as before.

## [3.3.0-trial.1] - trial build, not released

3.2.0-trial.3 made ready for acf-opencode's merge of upstream OpenCode v2.4.3 (head `9ddacac735`,
CP-ctx-101). It runs on that merge and on the acf-opencode build before it. ICM's system prompt, tool
descriptions, model tool schemas and notices and the configuration schema are unchanged from trial.3.

### Responses the provider's content filter refused (CP-ctx-101 C1)

- OpenCode never sends a refused response to a model again. ICM now treats one the same way: its tool outputs
  are not offered for management and are not counted in the context topology or in what a compress removes;
  `promote` answers that no tool part matches an output in it, and that nothing in the message can be promoted;
  a compress range leaves the refused message as it is and takes the messages around it, a range holding only
  refused messages is refused before it changes the queue, and a compressed block anchored on one can still be
  rewritten by its `bN`. Naming the refused message itself in a compress `preserve` still keeps it unomitted, as
  before, so OpenCode keeps showing its snapshot recovery note; its tool outputs cannot be preserved or reached.
  The message keeps its number, so later numbers do not move, and its step still counts toward the recent-output
  hold. Any other failed response is unchanged: OpenCode still sends its text and tool
  calls.

### Your `!` shell results (CP-ctx-101 C9)

- With the merge, OpenCode wraps the result of a shell command you run with `!` in
  `<background-result kind="shell" …>` instead of `<shell …>`, and a failed command ends with `Exit code: N`
  instead of `Exited with code N`. ICM reads both wrappers, so these results keep their `prune` and
  `extract-distill` refs, as results stored before the merge do; without this they could only be compressed
  as whole messages.

### Reasoning OpenCode drops (CP-ctx-101 C8)

- OpenCode sends no reasoning from a failed or interrupted response. What a compress plans to remove, the
  amount it applies and the context topology no longer count that reasoning either, so a compress no longer
  plans to remove reasoning the model was never sent.

### Debug snapshots (CP-ctx-101 C4)

- With the merge, a request's generation settings (`maxTokens`, `temperature`, `topP`, `topK`,
  `frequencyPenalty`, `presencePenalty`, `seed`, `stop`) are top-level fields. The snapshot record keeps
  them, as it kept the older `generation` object, when they are finite numbers or a list of stop strings; a
  value of any other shape is written as omitted.
- The merge also moves the request's transport settings to the top level. The record writes `headers` as names
  only (those on the request ICM sees, before the client adds its defaults); `timeout`, `includeRaw` and the
  request `id`, which OpenCode's session requests do not set, stay omitted. `http` still keeps names only: a
  client certificate's key and passphrase are never written.

### Host contract and tests (CP-ctx-101 C5, C7)

- The C0 pin moves to `0c14d3e5d4`, the context contract both the merge and the build before it carry. The A1
  converter check runs the merge's own converter (`9ddacac735`), and new A1 checks compare ICM's rules for
  refused rows, replayed GPT reasoning and `!` results with that converter, OpenAI's request lowering and
  OpenCode's own shell notice.
- The cache anchor's prediction of where OpenCode places the marker, and trial.3's hold, were re-checked against
  the merge and are unchanged. One case is new: the merge moves a tool-change notice that sits between a tool call
  and its result to after the result, and the anchor no longer moves back from such a result.

## [3.2.0-trial.3] - trial build, not released

3.2.0-trial.2 with one change to how long the cache anchor is declared. ICM's system prompt, tool descriptions, model
tool schemas and notices, the configuration schema and the host pin are unchanged from trial.2.

### Cache anchor: declared on one more request (CP-ctx-099 Revision 14)

- **The field result.** After an application, the next Claude request sometimes read from cache only through the
  system prompt and rewrote everything after it: after 46 of 144 applications before the cache anchor (2026-11-26 to
  29) and 8 of 53 with it (2026-11-29 to 30). Each lost case followed an applying response with no thinking block:
  54 of 60 such responses were followed by a loss, and none of 137 with thinking. Rebuilt offline with OpenCode's
  lowering, the 53 later pairs' next requests equal their applying requests through the applying request's end,
  apart from cache markers. By where the cache read ended, 7 of the 8 later losses' applying requests had read
  through the anchor, but the next request did not mark it, and it lay beyond the provider's 20-block lookback from
  that request's own breakpoint.
- **What ICM now declares.** The row the applying request carried is declared again on its successor, whether or not
  the applying response had thinking, and on no later request: another application starts its own anchor. ICM knows
  the successor by its reading: the usage of the very request and attempt that carried the row, with no other request
  prepared between them. So nothing is held after a request whose final attempt went out without the row, or after a
  recovery that did not carry it. The row is
  not declared there when a newly staged queue has its own row, which takes its place; when a staged change starts
  at or before it, or at a place ICM cannot locate; when the request no longer presents it; or when OpenCode would
  not key it. A walked-back row is declared as walked back. Whether the successor then reads up to it is for the
  field to show.
- **Diagnostics.** The successor's `ICM cache anchor dispatched` line has `source=held`. Where ICM declines to
  declare the row there, `ICM cache anchor held-skipped` gives the `reason`, with the request's `attempt` and
  `assistantMessageID`; a hold can also end, without that line, by the events that end a pending anchor. `ICM cache
  anchor cleared` reports where a hold ends, `reason=held-spent` on the request after it. A dispatched line records
  what ICM declared; OpenCode can still leave the row unmarked. Other lines are unchanged.

## [3.2.0-trial.2] - trial build, not released

3.2.0-trial.1 with one change to where the cache anchor goes. ICM's system prompt, tool descriptions, model tool
schemas and notices, the configuration schema and the host pin are unchanged from trial.1.

### Cache anchor: not on a tool result the application follows with a block (CP-ctx-099 Revision 13)

- **The field result.** In trial.1's daily field data of 2026-11-29 to 30, 10 of 64 Claude requests after an
  application read from cache only through the system prompt, and wrote 36K to 236K tokens each. Each anchor was the
  tool result of the agent's previous management call. In the staged requests the next message was an assistant
  message starting with signed thinking and calling a local tool; the application put a compressed block right after
  the tool result. OpenCode placed the breakpoint identically in both requests, and the provider returned no entry at
  it. Text anchors with the same change read in 14 of 14 cases, and tool-result anchors outside that shape in 12 of 12.
- **What ICM now declares.** In that shape only, ICM declares the nearest earlier row that OpenCode would mark at a
  text block, or at a user's image or document: a user message, a compressed block, or an assistant message with
  nonblank text. Where there is none,
  OpenCode would not mark it, or it lies before the first user message, ICM declares the row it declared before.
  Whether the provider then reads the entry is for the field to show.
- **Diagnostics.** The `ICM cache anchor dispatched` line gains `walkback=tool-result-follower` and `from=<row>`
  when ICM moved the anchor, and is otherwise unchanged. When the case held but ICM kept the row, `ICM cache anchor
  walk-back kept` gives the reason.

## [3.2.0-trial.1] - trial build, not released

Built for our own use: 3.1.0 with the cache anchor (CP-ctx-099). Only the anchor needs an acf-opencode build
carrying CP-ocp-126; on other hosts ICM works as 3.1.0 does. ICM's own system prompt, tool descriptions, model tool
schemas and notices are unchanged from 3.1.0. The configuration schema gains one setting,
`tools.settings.cacheAnchor`.

### Cache anchor for the request after an application (CP-ctx-099)

- **The problem.** After an application that edits history more than about 20 blocks before the newest message,
  the next Claude request rewrote its cache from the end of the system prompt: 104 of 137 applications in the daily
  field data of 2026-11-25 to 27.
- **What ICM declares.** While a queue is staged, ICM names the last conversation row the application will leave
  unchanged, in its `project` answer (`cacheAnchor`). It does so only on a host that advertises the context API
  feature `cache-anchor`.
- **What OpenCode does.** On an eligible Anthropic request OpenCode can keep a cache breakpoint on that row, so the
  request after the application can read the unchanged history from cache while the provider still holds that
  entry. OpenCode decides per request and declines in shapes CP-ocp-126 names.
- **The bound.** ICM bounds the application by the staged operations, by blocks overflow protection created that
  the application will convert, and by live withheld output. It arms the anchor after an accepted
  `execute-management` or overflow application only when the anchor went out on an earlier request and the commit
  changed nothing before it. `/sweep` arms nothing.
- **No change to what the model sees.**
- **Routes.** Anthropic routes only: the ChatGPT-sign-in GPT route refuses explicit cache markers.
- **Without the host feature** every `project` answer is unchanged.
- **The switch.** `tools.settings.cacheAnchor` (default `true`). With `false`, ICM declares no anchor, so every
  `project` answer is as on a host without the feature. It applies when ICM next activates for a project; restart
  the OpenCode service so every open project does. Only a boolean overrides a lower layer.
- **Diagnostics.** With `debug` on, each prepared request ICM answers logs one line: `ICM cache anchor dispatched`
  with the declared row, or `ICM cache anchor none` with the reason, each with the request's `attempt` and
  `assistantMessageID`, for matching a request to its provider cache usage.
- **Host pin.** The C0 contract is re-pinned to acf-opencode `a39968a9be` (CP-ocp-126: `Projection.cacheAnchor` and
  the feature `cache-anchor`), the child of CP-ocp-124's `8034b73dfe`. The local contract now mirrors the field.

## [3.1.0] — 2026-11-28

The first public release of ICM 3.x. It carries the changes of 3.0.0 to 3.0.4, which were not published on
their own, and changes three things agents meet: how an applied `compress` call appears in later requests,
the text that asks them to plan management from their whole context, and what a management call's result
and the figures after an application say. The system prompt changes in every mode; so do the
management-entry and checkpoint notices, some call results and refusals, the overflow directive's queue
figure and the user-only receipts, as described below. Tool descriptions, tool-call schemas and
configuration keys are unchanged from 3.0.4's. Two defaults change to the settings our daily use runs: a
model outside the built-in `compact` choice gets `auto`'s choice instead of `cyclic`, and `optimize`'s
checkpoint interval is 200,000 tokens instead of 150,000 (*Defaults, messages and notices*). ICM's log folder
moves into OpenCode's data folder, beside OpenCode's own logs (*Logs follow OpenCode's data folder*). It needs an
acf-opencode build that labels errored tool calls, as `v2.2.5-acf.1` does. `icm-cmd version` reports 3.1.0.

The applied-call display and the whole-context planning text ran in our daily use before this release; the
changes under *Result accuracy* through *Faster preparation after an execute* have targeted tests, and the
release is published only after its own packet passes our release qualification run (A6) on the final
acf-opencode release tag, with Bun 1.4.4.

### Applied compress calls (CP-ctx-090)

- **An applied compress call shows `{}` and a note.** Agents copied the earlier placeholder sentence into new
  calls. Once `execute-management` has applied a qualifying `compress` call, or has applied later management in
  the same session, later requests show its arguments as `{}` and its result, in place of `Queued compress …`,
  as a note from ICM: `ICM · This call's summary became block b7, after which ICM pruned this call's arguments
  (topic "…", range msg0012 to msg0040).` While staged, a call shows its real arguments; an execute whose queue
  all dropped does not count, and a call that overflow protection applied keeps its full form until then. A
  call qualifies when its arguments and result get shorter, and fewer tokens when counting works.
  `extract-distill` is unchanged: an applied target still shows the placeholder sentence.
- **The texts that describe it say "pruned".** The system prompt's sentence about applied calls says an
  applied compress call can show "with its arguments pruned and a result recording its block"; the refusals
  for a `compress` call missing `content` or `content.summary` end "ICM can prune an applied call's arguments
  from its display; a new call carries its own." while the display is on.
- **The note is refused as a summary or distillation**, in either variant and with or without a trailing
  message label, as the earlier placeholder forms are; a note quoted inside a longer synthesis is accepted.
- **One owner per call.** Pruning or distilling the note's result returns the call to its full arguments beside
  that new result; ICM's display records for the call are retired in the same commit, so turning the display
  off later cannot undo the agent's edit. An `extract-distill` placeholder stays beside an edit of that call's
  result. Overflow protection never withholds a `compress` call's result.
- **A one-time prefix change per resumed session.** After an update from a 3.0.x build, each resumed session's
  earlier qualifying calls are rewritten once, from the first such call on, when ICM's background plan lands:
  in a settled session, usually at its second request after the restart, sometimes later. What that costs in
  cache and kept reasoning varies by provider and route, and is not measured.
- **Turning it off, and going back to an earlier version.** `tools.settings.appliedCallPlaceholders: false`
  shows full authored inputs and results again; each session's stored display records show again at its next
  request ([docs/tools.md](docs/tools.md)). A version before 3.1.0, such as 3.0.4, cannot read those records:
  in a session that holds them, it refuses every deliberate management commit, applying nothing and keeping
  the queue, while requests, the display as recorded and the overflow floor keep working. So before going back,
  set `appliedCallPlaceholders: false` under 3.1.0 and let each such session make one request; an earlier
  version then works normally in it.

### Whole-context planning (CP-ctx-091)

The text agents read when they open and plan a management phase asks them to plan from their whole context,
not only the work finished since their last pass. It changes text in every mode; no mechanism, threshold,
interval or tool changes.

- **Plan from the whole context.** The system prompt's *Plan* paragraph says that whatever prompted management -
  a finished stretch of work, a checkpoint or capacity pressure - the plan comes from the whole context, earlier
  summaries and older finished material included, each part judged by its current fitness; keeping what still
  serves is a sound result. The management-entry notice names the same span; the checkpoint notice asks about
  the whole context.
- **Every application is priced.** The cost paragraph says an application can make the next request reprocess
  the whole conversation however small its changes are, and every mode, `compact` included, now reads the
  one-plan sentence `optimize` and `cyclic` already carried. `compact`'s `init-management` line now leads with
  its condition: an assessment of the whole context concluding that preparation would serve the work ahead.
- **`compact`'s plan has an end.** `compact` and `optimize` prepare the "whole context" (was "whole working
  model"), and `compact`'s review of the staged result checks that the context it would leave passes the
  convergence test, as `optimize`'s plan does. `optimize`'s "warranted small pass" is now "warranted pass";
  `cyclic` ends management when what remains still serves the work ahead, not when most of it is refined.
- **The system prompt changes in every mode**, so a running session's first request after the update can lose
  its warm cache and earlier reasoning, as with any system-prompt change. Only notices written after the update
  carry the new notice wording.

### Result accuracy (CP-ctx-087 C7, CP-ctx-092)

- **Extract-distill fails as an error when no target stages**, as prune and compress do; the diagnostic text is
  unchanged, and the message keeps its `<icm-id>` under an acf-opencode build that labels errored tool calls, as
  this release requires. A call that stages at least one target still completes and lists its failed targets. A
  call that stages nothing no longer updates the last-management time the stats command shows. As with a failed
  prune, the error's short text can afterwards be removed only by compress; prune can still scrub the call's
  input (CP-ctx-087).
- **A compress result counts what the call takes out of your view.** `Queued compress for message range …: N
  message(s) (M tool call(s)) planned for summary replacement.` used to count the messages and tool calls in the
  range that the call would remove, including those earlier compressions had already folded into a block. It now
  counts only those still in the model's view when the call stages, as the user-only receipt has since 3.0.1, and
  when the range holds earlier blocks it says what the call does to them, in the tool's own words: `… planned for
  summary replacement; K earlier block(s) carried, J replaced.`, either part alone when the other is zero. The
  `preserved within range` count likewise counts only individually preserved outputs in view. What an ordinary call
  stages and applies is unchanged (CP-ctx-092).
- **Compress's internal-fault refusal says what to do.** Seven guards that report an inconsistency inside ICM while
  resolving a compress range, which no agent input reaches, carried legacy text, shared with DCP's current
  compress, that named an internal step ("Failed to map boundary matches back to raw messages", "Failed to resolve
  boundary IDs"). They now say that this is an internal ICM error and not the agent's IDs, that nothing staged, and
  to retry once and otherwise continue without the compress and mention the error in the response. The two guards
  that ran after the queue commit now run before it, so "staged nothing" holds at every site. With debug logging
  on, the log records which step failed (`Compress refused - range resolution fault`, `site`) (CP-ctx-092).

### Staging and execution in separate responses (CP-ctx-093)

- **`execute-management` waits for a later response.** An `execute-management` call in a response that also calls
  `compress`, `prune` or `extract-distill` now fails without applying anything, changing the queue or closing the
  phase: `execute-management did not apply or change your queue: this response also requested staging. Check the
  staging results and restage only missing operations you still want. Review the queue before calling
  execute-management in a later response.` The staging calls run under their own rules, so what they staged stays
  queued for an `execute-management` in a later response. Before, the execute could run before a sibling had staged,
  applying a partial plan or closing the phase on an empty queue. Where ICM cannot read the response, or the
  management state changes while it checks, the call likewise applies nothing and says so. A response that calls only
  `execute-management` behaves as before, and overflow protection can still apply a queue on its own.

### Figures after an application (CP-ctx-094)

- **The projection no longer counts the latest measured step's tool-call inputs twice.** The provider's reading
  counts the calls a step generated as visible output; ICM also counted their inputs as new content. Status
  figures, the overflow trigger and capacity entry were too high by those inputs (a compress summary or a file
  write can be thousands of tokens) until the next reading. An input now leaves the projection only as far as the
  reading's output can hold it, and only while the projection stands on that reading as measured: after an
  application or removal since the reading, and in the post-application estimate, inputs keep their earlier
  charge. A reading that reports no output, or too little, also keeps it. Results are still counted, and everything
  after the reading is unchanged.
- **The overflow directive says what the applied queue recovered**: `~X tokens recovered`, or `no capacity
  recovered` when the queue grew the context or left it unchanged, where it printed a bare `~X` (and `~-X` for a
  queue that added content). The figure is the capacity ICM credits, not the raw content change: with a projection,
  the projected request before less after the queue; without one, the removal guard's credited relief; where Core
  normalized the floor's commit, the accepted queue's own credited change, whose sign can differ from the
  proposal's. Removed reasoning earns no credit on Anthropic-family and unknown routes (CP-ctx-084), and a debit a
  reading contradicts earns none on any route, so such a queue recovered none. Where the figure is unknown, none is
  stated. The closed-phase action line after a completed reset no longer says the queue recovered capacity.
- **The execute receipt in the TUI uses the same words.** The user-only receipt of an execute-management states what
  the application recovered as ICM credits it, `~X tokens recovered` or `no capacity recovered`, in its title and
  body, in place of CP-ctx-085's `~X net removed`, `~X net added` or `no net change`: what the execute credited the
  context count with - on OpenCode v2 the removal guard's credited change for the count it installed, so a removal
  the reading contradicts recovers none however much content it removed; no amount where no count was credited.
  Its session total is unchanged. (`lib/ui/notification.ts`, `lib/tools/execute.ts`)
- **The overflow floor no longer counts restored call inputs as queue relief.** The floor sizes its need on the
  projection plus the call inputs the change above left out of it; when a queue removed the reading's own row, the
  queue's after-figure started from the projection without them, so those inputs read as relief and withholding
  could be skipped. It now starts from the same estimate.

### Block references (CP-ctx-095) and hidden windows

- **A malformed block carry marker is refused.** In a compress summary a line-final `(b07)`, `(b0)` or a number too
  large to be a block ID is now refused before staging: ``Compress failed: `content.summary` contains a malformed block
  carry marker: `(b07)`. To carry a block, use its exact ref in parentheses, for example `(b3)`. This call staged
  nothing and did not change your queue.`` Before, `(b07)` carried `b7` and the others were refused later as unknown or
  ignored. `(b7)` carries as before, and a mention that is not line-final still does not carry. Range endpoints keep
  their tolerance of case and spaces; an out-of-range numeric endpoint now takes the invalid-endpoint refusal instead of
  naming a rounded ID.
- **No console windows on Windows.** ICM starts its child processes hidden, so none can open a window that takes the
  keyboard focus.

### Faster preparation after an execute (CP-ctx-096)

- **The next request after an execute skips the full-history rebuild.** After ICM's own `execute-management` applies a
  queue, the next preparation keeps ICM's selection of what to show current from the records the application wrote,
  instead of re-deriving it from the whole history, when the application only added records on rows no earlier record
  covers; otherwise (a replaced or retired record, a block removal, a shared row, an operator sweep, Core normalizing
  the commit) it rebuilds as before. On a 3,000-pair test session with ten 60-row compressions, the post-execute step
  fell from about 91 ms to about 22 ms (median), within acf-opencode's 50 ms wait in all 20 preparations instead of
  none, so a request less often goes out without ICM's step. The request it prepares is the same; nothing an
  agent reads changes.

### Defaults, messages and notices

- **A model outside the built-in choice gets `auto`.** With no mode set, a model ICM does not give `compact` now
  runs `optimize` when its context window (OpenCode's `limit.context` for it) is at least `modeAutoThreshold`,
  300,000 tokens by default, and `cyclic` when the window is smaller or not yet known. Before, it always ran
  `cyclic`. This is the choice `"mode": "auto"` makes, and the one our daily use runs. Such a model with a window
  of 300,000 or more now receives the `optimize` system prompt and assessment checkpoints; no ICM text changes.
  The choice reads each request's own window, also when ICM prepares a request late; a request whose window
  ICM does not know runs `cyclic`.
  The built-in `compact` choice, an explicit mode and model or agent rules are unchanged. `mode` stays unset in
  the loaded settings, and the schema still declares no default, so an editor's completion writes none.
- **`accumulationInterval.optimize` defaults to 200,000.** It was 150,000, which interrupted work more often than
  our use found worthwhile; 200,000 is the interval our daily use runs. A configured interval is unchanged.
- **The schema describes `positionHints` as it is.** The key has no effect in 3.x: it does not control whether
  `icm-cmd enumerate` shows a row's `pos ~N%`, which it shows wherever a current position is available, and
  promote confirmations show no position. It is still accepted.
- **The schema's tool `permission` descriptions** now say that ICM does not prompt on its own but OpenCode's
  permission rules still apply to its tools, instead of saying that ICM's tools never request permission.
- **Two operator messages name the host release.** The instruction-refresh report and the notice-stack warning,
  shown only on a host that lacks those features, now ask for acf-opencode v2.2.5-acf.1 or later instead of an
  internal branch and commit.
- **Notices.** `THIRD_PARTY_NOTICES.md` and `licenses/NOTICES.md` list the three npm packages a packet ships and
  runs: `@anthropic-ai/tokenizer` 0.0.4, `tiktoken` 1.0.22 and `gpt-tokenizer` 3.4.0. `THIRD_PARTY_NOTICES.md`
  reproduces tiktoken's MIT licence, which its npm package does not carry. `licenses/NOTICES.md` now says that the
  Claude engines' source, generators and much of their evidence are held by ICM's maintainers and not published,
  that the `sourcePath` and `evidenceRef` fields name those maintainer-held references, and what a public builder
  can verify.
- **Docs.** `docs/configuration.md` says that a project's own `.opencode/icm.jsonc` can turn diagnostics on for
  that project, that links placed inside the log folder escape its retention, and that snapshots need a
  filesystem with hard links (without them, `.part` files are left in `context/`). INSTALL's `compaction.buffer`
  example says the buffer applies to every model and is for large windows only, with a small-window
  calculation. CONTRIBUTING says that on stock OpenCode, or when disabled, ICM still creates its example
  `icm.jsonc` and its log folder, which stays empty on a fresh start with diagnostics off.

### Logs follow OpenCode's data folder (CP-ctx-100)

- **ICM's log folder is now `<XDG_DATA_HOME>/opencode/log/icm`** (by default `~/.local/share/opencode/log/icm`,
  on every platform), inside the folder that holds OpenCode's own log files. It was
  `<XDG_CONFIG_HOME>/opencode/logs/icm`, inside the configuration folder, a place inherited from DCP. Debug logs,
  snapshots and their archives, the archive reader and the sweep record all go there. Settings stay in
  `icm.jsonc` in the configuration folder, and what ICM writes and how long it keeps it are unchanged.
- **The old folder is not read.** ICM does not move, read, sweep or delete logs an earlier build wrote under
  `<XDG_CONFIG_HOME>/opencode/logs/icm`. To keep them with new ones, move that `icm` folder to the new place while
  OpenCode is stopped, in place of the new `icm` folder if that is still empty; or read them where they are with
  the archive reader installed beside them.
- **No data folder, no file logs.** With `XDG_DATA_HOME` unset and no home directory, ICM turns file logging,
  snapshots, the archive reader and log maintenance off for that process, with a warning, instead of using a
  folder relative to the working folder. Context management is unaffected.
- **Docs.** `docs/configuration.md` says to keep logs on another drive by linking a folder above ICM's own `icm`
  folder, such as OpenCode's `log` folder, since ICM refuses `icm` itself as a link.

### icm-cmd's request and startup

- **icm-cmd keeps its request on loopback.** Its request carries ICM's token, the session ID and
  the command, and Bun's `fetch` sent it through `HTTP_PROXY` when that was set, including by a project's
  `.env`. The CLI now accepts only `http://127.0.0.1:<port>` as written, the loopback address ICM's listener
  publishes (a trailing `/` allowed), and refuses any other spelling before the token is attached. The port is
  the one in the address the agent's shell was given: the check keeps the request on loopback, it does not
  authenticate the listener. It also sets `NO_PROXY` to `127.0.0.1` for its own process (the form every
  supported Bun honours), and passes `proxy: false` and `redirect: "error"`.
- **icm-cmd ignores the current folder's `.env` and `bunfig.toml`.** The shims started Bun in the folder the
  agent ran `icm-cmd` in, so a project's `bunfig.toml` preload ran there and its `.env` could set a proxy. They
  now pass `--no-env-file --no-install --config=<packet>/bunfig.toml`, and the packet ships that
  `bunfig.toml` empty. On POSIX the shim finds the packet folder by shell expansion, so no helper program from
  `PATH` runs before Bun; on Windows it turns off delayed expansion, so a `!` in the packet path survives. The
  packet check (`scripts/v2/verify-packet.ts`) runs the shim from a folder holding a
  marker `.env` that names a fake proxy and a `bunfig.toml` preload, with `HTTP_PROXY` set too, and requires
  the request to reach ICM's stub with nothing at the proxy and no preload, and a probe run through the shim
  there to see no `.env` value and exactly those three flags.

### Removed

- **ICM no longer reads DCP's `dcp.jsonc` or `dcp.json`.** In the global folder, `$OPENCODE_CONFIG_DIR` and a
  project's `.opencode` folder, ICM reads only `icm.jsonc`, or `icm.json` when there is no `icm.jsonc`. Before, it
  fell back to a `dcp.jsonc` or `dcp.json` there, with a warning to rename it; that fallback and its warning are
  gone. Rename such a file to `icm.jsonc` to keep its settings. Where the global folder holds only a DCP file,
  ICM now writes its default `icm.jsonc` beside it.

### For maintainers

- The C0 contract is re-pinned to acf-opencode `c9bb925cd7`; the A1 fixture changes only its C0 source note.
- `licenses/NOTICES.md` has new pins (13,791 bytes, SHA-256 `bd6f736c…801b`) in `qualified-inventory.json` and the
  seven asset manifests. No asset identity changes: licence pins are outside every closure digest.
- The bug-report form's example environment names Bun 1.4.4.
- The snapshot-archive dry run (`scripts/verify-snapshot-archive-dry-run.ts`) refuses the new live log root, as
  configured and as its real path, through ICM's own resolver; a repeatable `--live-log-root <absolute path>` adds
  a root to refuse and never replaces this environment's; and a descendant whose name starts with two dots, such
  as `..scratch`, now counts as inside a refused root.

## [3.0.4] — not published on its own

Prepared as the first public release of ICM 3.x; its changes first shipped in 3.1.0. It carries the changes
of 3.0.0, 3.0.1, 3.0.2 and 3.0.3, which were not published on their own, and makes `compact` ICM's default
on recognized Claude and GPT routes whose providers document dropping reasoning after an edit to earlier
conversation. The templates of its prompts, tool descriptions and tool-call schemas, notices, injected text
and refusals are unchanged from 3.0.3's, but which mode a session runs in, and so which mode's system
prompt it receives, can change, as described below. `icm-cmd version` reports 3.0.4.

Daily-use evidence for it carried forward from 3.0.2; the 3.0.3 guard fixes and the 3.0.4 mode-selection
changes have targeted tests.

- **`compact` by default on recognized Claude and GPT routes.** Anthropic documents that an edit to
  earlier conversation invalidates the preserved thinking that follows it, which acf-opencode by default
  asks the API to drop, and OpenAI documents that from GPT-6.2 on its Responses API removes eligible
  reasoning items carried forward past content inserted or edited before them. `compact` is designed for
  such models, but 3.0.3 gave it to a model only through an explicit setting, such as an exact
  `modelModes` rule for every ID that could serve its requests, and a missing ID silently left the model
  in `optimize` or `cyclic`. Now, with no mode set, or with `auto`, ICM chooses `compact` for Claude 5.1
  or later on the `anthropic` and `amazon-bedrock` providers and for GPT-6.2 or later on `openai`. It
  checks the model ID OpenCode sends to the provider when that is supplied, so an alias is covered when
  the ID it sends is a covered model. Other models resolve as in 3.0.3: `cyclic` with no mode set, and
  `optimize` or `cyclic` by context window under `auto`. For each request ICM checks a `modelModes` rule (a `provider/model`
  key, then a bare model ID), then the agent's mode in `agentOverrides`, then a legacy `agentModes` entry,
  then the global `mode`; the built-in choice applies when none is set or the one that wins is `auto`.
  To use `compact` on other routes, such as Claude on `google-vertex` or any model on a provider ID of
  your own, select it explicitly, for example with a `modelModes` rule. ICM's built-in settings no longer
  set `mode` to `cyclic`, and `icm.schema.json` no longer declares `cyclic` as `mode`'s default, so an
  editor that fills in declared defaults does not turn the choice off. With `debug` on, a `Mode selected`
  entry in the session's debug log records, on the ordinary request path, the mode selected and its
  source, `reasoningBinding` for this choice, at a session's first selection and when either changes
  ([Choosing a mode](docs/modes.md#modes)).
- **What changes on upgrade.** Recognized requests with no setting, or a winning `auto`, now select
  `compact`: a configuration with no mode set runs covered Claude and GPT-6.2 models in `compact`, and
  one with `"mode": "auto"` and `compact` rules for Claude alone now runs GPT-6.2 and later on `openai`
  in `compact` too. A would-be `compact` request under request-only delivery uses `optimize`, as before.
  At the default intervals, `compact` offers assessment checkpoints
  after 250,000 tokens of accumulated work, against none in `cyclic` and 150,000 in `optimize`; it lets
  the agent open a management phase at any time during work, has no `sunsetSteps` close, and uses an
  applicable configured `compactThreshold`. A session that continues from an earlier version under a new
  mode receives that mode's system prompt at its next request, a change to earlier context that can
  invalidate reusable reasoning on a route that checks its prefix. To keep a model out of `compact`, give
  it a `modelModes` rule.
- **Each attempt of a request chooses its own mode.** In 3.0.3 ICM chose the mode once for each reply, so
  a retry that acf-opencode sent for the same reply on another model, or under another notice-delivery
  policy, kept the first attempt's mode: it could ignore a `modelModes` rule for the new model, or send
  `compact`'s system prompt alongside request-only notices. Each attempt now reselects the mode for its own
  serving model, agent and delivery policy; a retry does not repeat the reply's notice capture or stored
  write.
- **Corrections.** We previously said we knew of no comparable prefix constraint documented for the other
  models we run; OpenAI documents prefix-bound reasoning for GPT-6.2 and later on its Responses API. The warning for an unrecognized `mode` value now lists
  `compact` among the modes.

## [3.0.3] — not published on its own

Prepared as the first public release of ICM 3.x; its changes first shipped in 3.1.0. It carries the
changes of 3.0.0, 3.0.1 and 3.0.2, which were not published on their own, and fixes two checks that
refused valid use. The templates of its prompts, tool descriptions and schemas, notices, injected text
and refusals are unchanged from 3.0.2's. An `agentOverrides` entry with an unknown key now applies where
3.0.2 ignored it, so for that agent the mode, thresholds and checkpoint intervals can differ; without
such a key, configuration applies as in 3.0.2. `icm-cmd version` reports 3.0.3.

Field evidence for it was 3.0.2's, from daily use, and the two fixes below are covered by their own
tests.

- **An unknown key in an `agentOverrides` entry no longer discards the entry.** A misspelled key, or one
  from a newer ICM, at the top of an entry or inside its `thresholds` or `accumulationInterval`, made ICM
  ignore that agent's whole entry in that file: the agent lost the mode, thresholds and checkpoint
  intervals the entry set, and took those of an earlier file or the global settings. ICM now leaves out
  only the unknown key and applies the entry's other settings, and warns about the file's unknown keys as
  it does for unknown keys elsewhere; an unknown key is left out whatever its value. The entry is still
  ignored whole for a forbidden key (`__proto__`, `constructor` or `prototype`) in the entry or in its
  `thresholds` or `accumulationInterval`, a `mode` other than the four modes, a `thresholds` or
  `accumulationInterval` that is not an object, a recognized threshold or interval with a value of the
  wrong type or out of range, or thresholds out of order. A malformed `compactThreshold` is still skipped, leaving that value inherited,
  without discarding the entry.
- **The packet's external-manifest verifier runs on any Bun that can run it.** `external-manifest.ts
  verify`, which checks a copied packet against its external manifest, required the Bun 1.4.4 Windows
  x64 executable, though comparing bytes does not need it, so it could not run on Linux, macOS or another
  Bun version. It now runs on any Bun from 1.3.14, the oldest Bun the packet runs on (tested with
  1.3.14, 1.4.2 and 1.4.4 on Windows and with 1.3.14 and 1.4.4 on Linux), checks every file and binding
  as before, and reports the Bun the seal recorded (`sealedWith`), the Bun the packet was built with
  (`builtWithBun`) and the runtime that verified it (`verifiedWith`). A manifest whose seal recorded
  another runtime is verified and reported rather than refused. It verifies bytes, not where they are
  read from. On Windows it refuses reparse points in the packet and in its parent folders, and uses
  Windows PowerShell for that check when PowerShell 7 (`pwsh`) is not installed. Elsewhere it refuses a
  symbolic link inside the packet or as its root, but does not check the parent folders for links or
  the packet for mount points: verify the packet through a path you trust, and read its pass as
  verified bytes, not as a guarantee about where they are stored. Sealing still runs only on the
  maintainers' pinned Bun 1.4.4 executable: an official packet's receipt records it as evidence of the
  release's qualification, not as a requirement for installing, running or verifying a packet.
- **Documentation: Claude models and `compact`.** 3.0.3's documentation said that when you add or
  upgrade a Claude model you want in `compact`, you add a rule for every ID that can serve those
  requests: the IDs you select, the aliases you use, and any fallback model that also enforces
  Anthropic's prefix check; a request whose serving ID has no rule uses the agent's own mode if it has
  one, and otherwise the global mode. From 3.0.4 the built-in choice covers Claude 5.1 or later on
  `anthropic` and `amazon-bedrock` without rules; rules remain for other routes
  ([docs/configuration.md](docs/configuration.md#per-agent-and-per-model-settings), INSTALL.md step 5).

## [3.0.2] — not published on its own

A maintenance release that corrects ICM's context figure for some requests and keeps ICM's record of a request
whose output limit acf-opencode changed. The templates of its prompts, tool descriptions and schemas, notices,
injected text and refusals are unchanged from 3.0.1's. The figure is what an agent's context status shows, and
it decides when ICM shows a threshold notice, opens a capacity management phase or prepares overflow
protection, so a corrected figure can change the figures a notice shows, which notices appear, and when.
`icm-cmd version` reports 3.0.2.

- **The first figure of a turn after a reply that ended on reasoning alone is no longer about twice the
  request.** ICM publishes an early figure for each request, an estimate made before acf-opencode adds its
  message labels and finishes the request. When the previous reply ended its turn with reasoning only, with no
  text or tool call, that figure could not place the reply's reading in the request: ICM kept the reading's
  count and also counted the whole request again. The context status could read near or above 100% for a
  request well under half the limit, and in some sessions a capacity management phase opened at about 43%.
  With labels enabled, acf-opencode puts ICM's message label on an ordinary, unmodified reply, so the early
  figure now places the reading there and uses its count as the base, as the request's final count already did.
  With labels off (compress denied), or when a user message without an ID, such as a recovery notice, follows
  the reply, the early figure counts the request whole, as the next entry describes. If another plugin's hook
  changes the request or where the label lands, the early estimate can differ from the final one, which still
  follows the request as sent. 3.0.0 and 3.0.1 are affected.
- **A retry after a refused response is no longer counted twice.** When a provider refuses a response, for
  example by content filtering, after reporting its usage, acf-opencode offers that attempt's usage as the
  latest reading but never sends the refused attempt again. ICM kept the reading's count and also counted the
  whole request again: about twice the request's size, on the retry and on a fallback model's first request.
  The inflated figure could show a context status above 100%, open a capacity management phase, and lower
  acf-opencode's output limit for the retry to its 1,024-token minimum. Whenever ICM cannot place its reading's
  own response in a request, ICM now estimates the complete request, as it does for a request with no reading
  yet, without reusing that reading's provider count. Requests in which it could already place the response
  are counted as before.
  Overflow protection values a queued change that removes the reading's response against the figure it had
  before, spending only the relief that reading's count supports, so a change that adds tokens, or one whose
  removal the reading cannot vouch for, is not taken for one that frees them; where that before figure is not
  a clean count, it withholds instead and keeps the queue.
- **The early figure of a request counted whole includes the offered tool definitions and ICM's own system
  prompt.** ICM publishes a figure for a request before acf-opencode prepares it, for its phase and notice
  decisions. For a request ICM counts whole (one with no reading ICM can use yet, such as a session's first
  request or one after ICM enrolls or imports a session, and the requests above), that figure left out the tool
  definitions offered to the model and the system prompt ICM adds after making it, both of which the request's
  final count includes.
- **A request whose output limit acf-opencode changed keeps its debug snapshot and notice evidence.** When
  acf-opencode changed a request's output limit to fit its context figure, ICM lost what it had recorded for
  that request: its debug snapshot named no model, limits, figure or sources, and a checkpoint or management
  notice first shown in it was recorded as seen only at a later request. Both are now kept.

## [3.0.1] — not published on its own

A maintenance release that changes nothing ICM puts in model requests: its request handling is 3.0.0's, and
its prompts, tool descriptions and schemas, notices, injected text and refusal texts are byte-identical to
3.0.0's. An agent can see two differences outside model requests: `icm-cmd version` reports 3.0.1, and a
shell's PATH no longer repeats ICM's command folder.

- **Toasts and command reports follow a reconnected window.** After acf-opencode reconnects a window to a
  restarted or moved service, ICM's toasts and `/icm` report dialogs kept listening to the old service and
  stopped appearing in that window until it was reopened. ICM now subscribes again on the window's current
  client when its subscription ends, retrying after 1 second and doubling to at most 15 seconds. A toast or
  report sent while the window is between subscriptions is not shown. This needs an acf-opencode build whose
  TUI plugin context gives the window's current client (V2-85); on an earlier build ICM subscribes once, as
  3.0.0 did.
- **ICM's command folder is added to a shell's PATH once.** A service started from one of ICM's own shells
  inherited ICM's command folder in its PATH, and each new shell added it again. ICM now removes its own
  folder from the inherited PATH before putting it first. Every other entry keeps its place, empty entries
  included. An entry counts as ICM's folder only when it is spelled the same apart from trailing slashes
  and, on Windows, surrounding quotes, slash direction and the drive letter's case.
- **The compress receipt counts what leaves the context.** When a compress consolidates earlier blocks, its
  receipt counted every message and tool call in its range, including those the blocks had already removed,
  beside a token figure that counts only what is in context. It now counts the messages and tool calls it
  removes from context and names the blocks it consolidates separately, as in `Queued compress (3 messages,
  1 block, ~1.8K tokens planned)`. A compress whose range is still wholly in context, consolidating no block,
  reads as before. An expanded receipt no longer repeats its title as its first line. Agents see nothing
  different: the compress tool's own result is unchanged.
- **For maintainers: the packet seal tool pins the Bun 1.4.4 Windows x64 executable**
  (`scripts/v2/external-manifest.ts`), by its SHA-256; Bun 1.4.4 is the version acf-opencode v2.2.5-acf.1 is
  built with. Sealing a packet and running its shipped verifier both need that executable; a packet sealed
  by an earlier build names Bun 1.4.2 and verifies with that one.

## [3.0.0] — not published on its own

The first release of ICM 3.x, for OpenCode v2, running on
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode).

- **Runs on acf-opencode.** ICM registers as the context-management owner through acf-opencode's context
  API and replaces native compaction in the sessions it manages. On stock OpenCode v2 it reports itself
  inactive and registers nothing. It is installed as a packet built from source ([INSTALL.md](INSTALL.md)).
  This release is tested against acf-opencode v2.2.5-acf.1.
- **MIT licence.** ICM is released under the MIT licence. DCP, which ICM began from, is credited with its
  original licence in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); tokenizer data keeps its own
  licences ([lib/accounting/licenses/NOTICES.md](lib/accounting/licenses/NOTICES.md)).
- **Diagnostics are off by default** (CP-ctx-085). New debug logs are written only while `debug` is on,
  and new request snapshots only while `snapshots` is on (`"management"` or `"all"`); earlier builds
  wrote request snapshots by default. Retention of what is already in the log folder still runs.
- **Management refusals say what is true** (CP-ctx-087). Refusals name their actual cause, such as a
  `preserve` ref outside the call's range or a message no longer in view, and the revised compress refusals
  say that the call staged nothing. `icm-cmd init-management` with a management phase already open
  succeeds and says so. A summary or distillation that is a recognized variant of ICM's placeholder
  sentence, standing alone, is refused like an exact copy; quoting a placeholder inside a synthesis is
  still accepted.
- **Failed tool calls can carry their message's `msgNNNN` label** (CP-ctx-087). When acf-opencode puts an
  assistant message's label on a failed local tool call, it appends the label to that call's error text,
  and ICM counts it there. Pruning that call does not count the label as removed: it stays with the
  error, or acf-opencode moves it elsewhere in the message.
- **`icm-cmd version`** reports a packet's ICM version, the commit it was built from and its host pin,
  the acf-opencode commit whose context API the build was made against.
- **`icm-cmd`'s session commands act only on the session whose shell runs them** (CP-ctx-086).
- **Tests without acf-opencode.** `npm run test:public` runs the tests that need no export of acf-opencode's
  sources; pull requests run it in CI ([tests/README.md](tests/README.md)).
- **Documentation.** The README sets out what ICM is, why it works the way it does and the evidence so
  far; the reference for modes, tools, commands, configuration, models and the host moved to
  [docs/](docs/).
- **Removed:** DCP's demo images and session-analysis scripts.

The development history of 3.x before its release follows.

### Added
- **ICM 3.x on OpenCode v2 (`acf-main-v2`)**: ICM registers once per Location as the context-management owner through Core's context subsystem (CP-ocp-097, context API major 1) and keeps its management policy and accounting. Core stores ICM's records and owner state and presents the managed view. On stock OpenCode v2 ICM reports itself inactive and registers nothing.
- **ICM replaces native compaction in the sessions it manages**: `/compact` answers "/compact is disabled while a context-management plugin is active." Removing ICM's plugin entry, a project `"-icm"` directive or `"enabled": false` hands sessions to native compaction at their next use; enabling ICM again returns them. Subagents named in `disabledAgents` use native compaction.
- **The packet** (`scripts/v2/build.ts`, `scripts/v2/verify-packet.ts`): a self-contained build in `packet/v2`, installed by naming its directory in the global configuration. It carries no OpenCode source, and its one runtime OpenCode import is the context-subsystem module. Verification checks the manifest, loads the packet on a stock host (inactive report) and on a packed ACF host, and records `packet/verification.json`. Building needs Bun 1.4.2 or later; the packet runs on Bun 1.3.14.
- **Resuming v1 sessions**: `scripts/v2/v1-import-extract.ts` extracts a v1 session's ICM state into a packet. `/icm import` dry-runs it, reporting numbered losses, and `/icm import --apply` converts the session; the import must come before ICM's first write in that session. Tested on state format 7 from the builds of October 3 to November 8, 2026; older state files convert best effort, labelled so. With an OpenCode importer carrying CP-ocp-106, v1's receipts arrive as user-only notes; the converter excludes them as ICM's view does and refuses by name (`receipt-anchor`) a v1 block or output anchored at one. Not yet qualified on a real host with OpenCode's importer.
- **INSTALL.md and the external manifest** (`scripts/v2/external-manifest.ts`): the packet carries `INSTALL.md`, the installation guide. `external-manifest.ts seal` writes a per-file SHA-256 manifest outside the packet, bound to the in-packet `MANIFEST.json`; `external-manifest.ts verify`, shipped in the packet too, checks a copied packet against it, read-only: against a recorded manifest SHA-256 (`--expect-sha256`), with member-name and ancestor-reparse rules, and with the in-packet `MANIFEST.json` descriptor bound to the verified file.
- **The config-dir layer is read once when it is the global file.** A launcher home sets `$OPENCODE_CONFIG_DIR` to the global folder; ICM now compares resolved real paths (case-insensitive on Windows) and skips that layer, so a global-only key (`snapshotRetention`, `dailyLogRetention`, `memoryLimits`) no longer warns once per activation. A different config-dir file and a project file still load and warn as before (`isSameConfigFile`; `tests/host-v2-config-same-file.test.ts`).
- **Instruction refresh**: `execute-management` takes an optional `refreshInstructions` argument on OpenCode builds with `session.refreshInstructions` (CP-ctx-080).
- **Receipts in chat**: management receipts, `/icm` output and ICM's user-facing warnings are user-only chat notes where OpenCode has `session.note` (added to acf-opencode by CP-ocp-097). Elsewhere they are toasts and dialogs, with one warning per activation. A session that holds notes must stay on a note-aware OpenCode: an older build sends the notes' text to the model. Roll back only with fresh sessions or sessions without notes.
- **Log maintenance on OpenCode v2**: an activation that maintains the log folder (from CP-ctx-085, one with a diagnostic setting on, or with earlier output present or a corpus folder it cannot show empty) sweeps when it starts and re-checks while running. Failures go to ICM's base daily log, `daily/<UTC date>.log`, whether or not `debug` is on; `icm-cmd log-sweep --status` names that destination.
- **`memoryLimits`** (global config only): `rowIndexPoolBytes` and `recoveryRetentionBytes`, limits on ICM's estimated retained bytes (not on the process's memory), each `"auto"` (1.25% of RAM, clamped to 256 MiB–2 GiB) or a byte count.

### Changed
- **`owns` answers synchronously** from Core's parentage facts: a configured-disabled name declines only a subagent; a primary with that name stays managed.
- **`/icm help`** states 3.x's undo, compaction replacement, switch-off and `/icm import`.
- **zod 4.1.8 → 4.6.7**, past GHSA-mrhx-c7xc-m3w5 (high: memory exhaustion validating oversized constrained collections). Tool-argument descriptions now reach the model through zod's own Standard JSON Schema; the separate `toolInput` wrapper is removed.
- **README**: 3.x requirements, packet installation, the v1 converter, and current modes, thresholds, tools, commands and owner hooks. The earlier line's `performance-plus-cache`-style modes, activation/nudge/performance-cap thresholds, manageable-items list and DCP always-on recipe are removed from the documentation; the old mode names still run as `cyclic`, with a warning.
- **No removal credit for reasoning on Anthropic-family or unknown routes** (CP-ctx-084). Whether Anthropic bills a kept thinking block depends on its model, whether it is readable and the prefix policy, and ICM does not establish billing block by block, so a removed reasoning part now earns no removal credit on those routes, whichever model produced it: the removal guard, every caller that passes through it, the counts-only floor relief, the classification of converted reasoning, the thinking-block wrapper and the agent-facing "Planned reduction", "Queue: ... planned", "Projected after execution" and reset planned figures all use one policy. Counting is unchanged; GPT and other routes are unchanged; statistics and log fields stay raw. Until the next qualifying provider reading, the figure after such an application stays higher by the reasoning it no longer credits.
- **Diagnostics are opt-in** (CP-ctx-085). `snapshots` now defaults to `"off"` (it was `"all"`); `debug` stays `false`. An activation with both off installs no archive reader, runs no log maintenance and schedules none, unless `daily/`, `context/` or `staging/` under `logs/icm` holds output from an earlier opt-in or cannot be read as a plain folder; then it keeps maintaining that output under the unchanged retention rules. Each activation decides when it starts: if no activation that maintains the folder remains, output another project writes later waits for the next activation or `icm-cmd log-sweep`. The probe lists a present folder synchronously (about 3 ms at 10,000 entries on Bun 1.4.2). Set `"snapshots"` explicitly to keep request snapshots. (`lib/config.ts`, `icm.schema.json`, `lib/host/v2/maintenance.ts`, `lib/log-maintenance.ts`)
- **The execute receipt states a signed net change** (CP-ctx-085): `~X net removed`, `~X net added` or `no net change`, in place of `total ~X recovered`, which clamped growth to zero. The figure is the estimated content change; on Anthropic-family and unknown routes removed reasoning earns no removal credit (CP-ctx-084), so the context figure can fall by less. (`lib/ui/notification.ts`)
- **Failed tool calls carry their `msgNNNN` label inside the error text** (CP-ctx-087 C13, with Core CP-ocp-097 17.44). When Core selects a local errored result for an assistant row's label, it appends the label to that error message; a provider-run tool's error stays unlabelled. ICM prices that label like any other: a prune that scrubs a failed call's input leaves the label with its error, and an application that drops the row's label carrier counts the label once on the tool Core moves it to. ICM strips an echoed label from a local error as Core does. **Needs OpenCode acf-main-v2 at or after `9e2db57f84`** (tested against the C0 contract `7de7ae1b28`); this packet must not run on an older build. One accepted residual: on the first request after the upgrade, a reading taken by the older build does not count the new labels before it, so the figure is low by those labels until the next qualifying reading (about 1.1K tokens at most in the 2026-11-19 field census, an estimate under its counting assumptions).
- **Management refusals say what is true** (CP-ctx-087). A compress `preserve` ref whose message lies outside the call's range now reads `its message is outside the range` and names that range, and one whose message is no longer in the conversation context reads `its message is not available in the current conversation context`; both used to read `not found`. An enumerate selector that does not resolve says it could not be resolved in the messages ICM last recorded for management, which does not include messages that compression had removed from view before it was taken, or messages added since (it read `is not in this conversation.`). `enumerate unavailable (no observation captured yet)` now states what ICM needs to record those messages and says to retry in the next batch of tool calls while the phase stays open. A message-ref promote with nothing to release says that nothing in the message has protection that promotion lifts. The once-per-interval refusal in a mode without checkpoints carries the `init-management unavailable:` lead-in, and the phase-gate refusal reads `No management phase is open; respect phase boundaries.` The step-hold refusal no longer says `no action needed`; it says that promotion does not lift the hold, and compress's empty-range refusal says the same. Compress refusals that said `No changes applied.` now say `This call staged nothing and did not change your queue.` in its place. (`lib/tools/compress.ts`, `lib/tools/compress-utils.ts`, `lib/commands/enumerate.ts`, `lib/commands/promote.ts`, `lib/commands/init-management.ts`, `lib/tools/manage-rejects.ts`)
- **`icm-cmd init-management` with a management phase already open succeeds** (exit 0) with `Management phase already open.` and the context readout (CP-ctx-087). It changes nothing, as before.
- **The placeholder-copy guard also refuses edited placeholders** (CP-ctx-087). A compress summary or extract-distill distillation that is ICM's `[this text is a placeholder stub; …]` sentence with small edits, standing alone and followed by nothing but `(bN)` markers, is refused like an exact placeholder. Such text used to be applied, replacing a real range with a placeholder-like block. Quoting a placeholder inside a synthesis is still accepted.
- **The placeholder-copy refusals describe the field, not the display** (CP-ctx-087). They say what `content.summary` or `distillation` stages and what an applied-call placeholder marks; their opening sentences are unchanged.

### Fixed
- **An application that drops a row's label carrier counts the label where Core moves it** (CP-ctx-087 C13 code review). Pruning a failed or completed `edit`/`write` drops the item; Core then labels the row's next local tool, or the row's text when no tool is left, so ICM no longer credits that label as removed, in explicit execution and in the floor's tier zero alike. Raw application repricing also keeps a provider-run tool's completed output as Core presents it, and a non-string error diagnostic no longer stops the projection hook. (`lib/host/v2/application-accounting.ts`, `lib/host/v2/canonical-counting.ts`, `lib/host/v2/accounting.ts`)
- **A Core-normalized explicit application keeps its repriced guard outcome** (CP-ctx-085). The correction's installation carries its own repricing's `withheldCredit`/`degraded` flags, so a contradicted correction keeps its HOLD guard and the removal-estimate qualifier. Counts are unchanged. A restart still reconstructs the HOLD without guard flags, as before. (`lib/host/v2/accounting.ts`)
- **`scripts/v2/verify-packet.ts` runs from an ICM-managed shell** (CP-ctx-085). Its child no longer inherits the shell's `ICM_MESSAGE_ID`, `ICM_SHELL_SOURCE`, `OPENCODE_CONFIG_DIR` or `OPENCODE_CONFIG`, and its stub check asserts that no message ID or shell source reaches the CLI request.
- **`icm-cmd`'s session commands act only on their own session** (CP-ctx-086). Each shell OpenCode creates for a managed session gets its own credential, and ICM takes the session from that credential, not from the request. Commands that change ICM's state (`init-management`, `promote`, `reset`, `queue-clear`) also require OpenCode to record the shell call that ran them as still running when ICM checks it. The CLI's interface is unchanged. (`lib/ipc-credential.ts`, `lib/ipc-server.ts`, `lib/host/v2/shell.ts`, `lib/host/v2/command-services.ts`)

---

## [Unreleased] — ICM 2.x for OpenCode 1.x

Development of ICM's earlier line for OpenCode 1.x after March 8, 2026. That line was not released separately; 3.0.0 carries its management policy and accounting forward.

### Added
- **CP-ctx-081 ICM 3.x snapshot header, allowlist redaction and reader commands** (ICM 3.x only; ICM 2.x is unchanged): Each captured request is one compact record, `{"icmSnapshot":1,"header":…,"request":…,"sources":…}`, published under the same `<ISO-ms>.json` name and protocol. The header names the request (`sessionID`, `assistantMessageID`, `attempt`, `revision`), why it was captured (`capture.mode`, and under `management` its `reasons`), ICM's phase (the five management-predicate flags, mode and cycle, sampled where the capture decision is sampled, or `null` when no policy entry exists), ICM's figure for the request (`done`, `pending`, `failed` or `none`), Core's floor outcome and the message count; it is frozen synchronously at `prepared`. The request is an allowlist projection: `system`, `messages`, `tools`, `toolChoice`, `generation`, `cache` and `promptCacheKey` are Core's values, byte-identical to their own serialization; the model is a descriptor of named values (provider, model ID, project facts, route kind, base URL as scheme/host/path, limits); `http` keeps header names, query names and body keys; `providerOptions` keeps option names; every other field, present or future, is `{"icm":"omitted"}`. `sources` carries Core's per-message source row (and tool-result item) for this exact request object, carried from `project` to `prepared`, or `available: false` with every entry `null`. The `Prepared observed` debug line gains `snapshot` (the file name allocated at `prepared`, or `none`). The archive reader gains `requests --session`, `cat --session (--key | --message id[/attempt]) [--part header|request|sources]` (exact member bytes, only for canonical JSON) and `diff` (matching by source row, item and occurrence, unsourced messages by content and labelled so); existing commands are unchanged. The `snapshots` default stays `"all"`; the schema documents `"management"` for sustained high-rate operation. (`lib/host/v2/snapshot-record.ts`, `lib/host/v2/request-driver.ts`, `lib/logger.ts`, `scripts/templates/archive-reader/`, `icm.schema.json`, `README.md`, `tests/host-v2-snapshot-record.test.ts`, `tests/host-v2-request-driver.test.ts`, `tests/snapshot-logging.test.ts`)
- **CP-ctx-077 applied management-call placeholders**: Applied `compress` summaries and `extract-distill` distillations render as fixed placeholders in their authoring calls, identified by exact journal author identity and surviving application. Multi-target distillation calls qualify as a whole; blank distillations stay untouched. The whole serialized input must shrink under the step's overflow counter after the character pre-filter; failed counting uses a degraded character-only fallback. Successful decisions are memoized per call and counter identity without saving new fields. Stored history, products, drafts, prune calls and execute continuity are unchanged; later management of a product keeps the old placeholder. Undo and render suppression price restored input text. `tools.settings.appliedCallPlaceholders` defaults to `true`; `false` plus restart restores base presentation and removes the conditional system-prompt sentence. Its startup charge prices only restored author input, never the whole view, until an earned reading; sessions first transformed without records never arm it. Literal placeholder copies are refused as new summary/distillation text, with per-target extract-distill errors naming the rejected target. Only authoritative transforms log `Applied-call placeholders`, and only when the application index changes. Undo index derivations are skipped while all authored commits survive. Ordinary execution estimates deliberately do not credit this additional relief before a qualifying reading. Code rollback is not management undo and cannot price restored text on an old build; use fresh sessions near the input limit.
- **CP-ctx-071 debug-log retention and `icm-cmd log-sweep`**: The maintenance sweep now also keeps `logs/icm/daily/` bounded. A debug log idle for `dailyLogRetention.plainDays` (default 7) is gzip-compressed in place, keeping its modification time; the plain file is removed only after the compressed copy is flushed, read back byte-identical and published under a name that never overwrites, and only if the plain file is unchanged. A compressed log is deleted at `dailyLogRetention.retainDays` (default 45) on both the wall clock and a count of later dates carrying some debug log's last write; deletion is bound to the judged file's identity. Plain logs are never deleted. The new agent command `icm-cmd log-sweep [--snapshot-plain-days N]` runs the sweep now in the calling process, against its own log root, ignoring `sweepIntervalHours` but not the sweep lock; `--status` reports without writing. It is dispatched before the session lookup and transcript fetch, is not an authority command, and is not in the system prompt. `dailyLogRetention` is global-only, like `snapshotRetention`. The two historical-producer test overlays now pin the archive-reader templates, the generated reader's real input, instead of `lib/log-maintenance`, which they already serve from Git. Empty session folders in `context/` and empty date folders in `daily/` are removed once empty and unchanged for 24 hours, by a non-recursive removal the operating system refuses for a non-empty folder; ICM's writers recreate a folder they find gone and retry once (`appendRecreatingFolder`, `openPartRecreatingFolder`), and the new `removal.ts` class `empty-session-directory` consults no timestamps (the sweeper owns the age guard). (`lib/logger.ts`, `lib/log-maintenance/removal.ts`, `lib/log-maintenance/constants.ts`, `lib/log-maintenance/daily-logs.ts`, `lib/log-maintenance/sweeper.ts`, `lib/log-maintenance/lock.ts`, `lib/log-maintenance/sweep-state.ts`, `lib/commands/log-sweep.ts`, `lib/ipc-server.ts`, `lib/cli.ts`, `lib/commands/types.ts`, `lib/hooks.ts`, `lib/config.ts`, `icm.schema.json`, `index.ts`, `tests/cp071-log-retention.test.ts`, `tests/cp054-source-overlay.mjs`, `tests/cp058-bound-v6-overlay.mjs`)
- **CP-ctx-054 effective-protection disclosure**: `/icm context` now reports the three relation-scoped protection lists, user-message and file-pattern protection, the governing step hold, and promotion state; one `Protection (effective)` record is also written to each session log at its first transform. The documented Task-off configuration makes all three independent settings observable before use. (`lib/commands/context.ts`, `lib/hooks.ts`, `README.md`)
- **Exact-Opus ordinary body accounting (CP-ctx-053 Phase C)**: An immutable startup registry now routes only a corroborated accepted `anthropic` / `claude-opus-5` reading to the selected count-only V5 WASM profile; provisional, unavailable, unresolved, and all other provider/model identities retain the complete legacy path. Ordinary management carries V1 selected arithmetic, queue-first overflow carries V2 incumbent arithmetic over staged placeholders, and explicit execution carries V3 incumbent arithmetic over bound real summaries. Per-target paired valuation survives supersession, compile, bind, degrade, sweep, sticky HOLD/R2, overflow writeback, compaction, reset, and repeated execution without changing the dedicated overflow formula or rough list/cache estimates. A process-only current/baseline counterpart prevents unlike numeric reuse; modern sidecars omit estimator continuity, expose legacy numeric totals as zero to old readers, and retain additive epoch-tagged totals for new readers. (`index.ts`, `lib/accounting/`, `lib/state/`, `lib/tools/`, `lib/messages/`, `lib/commands/`)
- **Accepted-reading ordinary counter epochs**: ICM now binds its ordinary local estimate, staged management, and numeric management statistics to a bounded, canonical epoch derived from the latest accepted provider reading. Exact Anthropic API model IDs (`claude-opus-5`, `claude-sonnet-5`, and `claude-fable-5-1`) are admitted provisionally under the unchanged legacy counter, while valid model limits remain usable when API identity is unresolved. A current-request/accepted-reading mismatch preserves the accepted estimate but freezes ordinary phase decisions; explicit execution fails before mutation, sweep synchronizes or declines, and transport-first overflow preflight remains available. Persisted v6 state stays additive and backward-readable, legacy accumulation is re-armed without invented currency, positive credits cannot cross stats epochs, and exact invocation attribution remains intact. Phase A changes no counting arithmetic, prompt/config/package surface, provider traffic, or deployment state. (`lib/hooks.ts`, `lib/messages/sync.ts`, `lib/state/ordinary-counter-epoch.ts`, `lib/state/`, `lib/tools/execute.ts`, `lib/commands/`)
- **Current-request model-limit prerequisite**: Before the existing messages-transform accounting scan, ICM can hydrate the exact request model's context/input/output limits from OpenCode's live provider catalog when limits are absent or belong to a different `(providerID, modelID)`. The lookup is exact, runtime-validated, bounded to two seconds, process-local, and no-write on every failure; the accepted system-transform observation remains authoritative. (`lib/hooks.ts`, `lib/state/types.ts`)
- **Explicit context-count provenance**: Every post-construction `lastTokenCount` mutation now goes through a discriminated setter that pairs the count with `measured` or `derived` provenance. Agent-facing figures use that provenance—rather than management-tool presence—to label ICM-derived estimates, including sticky-baseline and overflow projections. (`lib/state/context-count.ts`, `lib/hooks.ts`, `lib/messages/`, `lib/state/`)
- **Sparse `contextAwareness.agentOverrides`**: Exact agent names can override canonical mode, individual advisory/management/critical thresholds, and individual cyclic/optimize accumulation intervals. Config layers merge these values by agent and leaf; omitted leaves inherit the fully merged global policy. Dynamic JSONC maps are normalized through the real parser path with forbidden-key and prototype-pollution defenses. (`lib/config.ts`, `icm.schema.json`)
- **Enrollment-time effective policy**: Each managed session receives one immutable policy for the life of the running process after authoritative agent identity and current model identity are established. Legacy `agentModes` and enrollment-model `modelModes` remain fallback mode sources; later messages do not reselect policy. A process restart reloads current config and re-derives the non-persisted policy during authoritative chat enrollment or cold recovery with persisted agent identity; cold recovery seeds the first observed model only when absent. (`index.ts`, `lib/enrollment.ts`, `lib/hooks.ts`, `lib/state/types.ts`, `lib/state/state.ts`)
- **Disabled-subagent continuation diagnostic**: When `disabledAgents` is nonempty while OpenCode automatic compaction is explicitly disabled, ICM emits a one-shot error log and toast identifying the unprotected subagents. (`index.ts`)
- **Asynchronous Task-return parity**: A background Task's result arrives as a host-delivered callback message rather than as a tool output, and ICM previously could not see it as a Task return at all. It now does, at every surface. The callback receives a message ref and is visible to the agent; it is protected as a `task` return regardless of how the host delivered it; `icm-cmd promote msgNNNN` grants it; and its returned content is then addressed as a compound-ref region (`msg0042-task_result`, or `msg0042-task_error` for a failed or cancelled Task) for `prune` and `extract-distill`. Body operations replace only that region and preserve the surrounding `<task id=… state=…>` envelope, so the outcome and the child session handle survive and the full transcript stays retrievable from session storage. `compress` remains message-scale: a promoted callback folds into the summary, and `preserve` retains it by message ref. Callback bytes are also overflow withholding candidates at the storage-only tier — previously they counted toward the input-limit projection with no recovery tier available to them — with recovery notices naming the parent callback as the exact body source and the child session only as transcript provenance. Protection here is representation-independent, per relation: body authority and compress anchoring follow their own configured lists for both synchronous Task outputs and asynchronous callback regions. `protectedUserMessages` is unaffected: it governs user-*authored* content, not every message the host records with role `user`. No config key is added. (`lib/messages/async-task-return.ts`, `lib/messages/`, `lib/tools/`, `lib/state/`, `lib/commands/`, `lib/prompts/`, `icm.schema.json`)

### Changed
- **CP-ctx-075 compress without a permission prompt (candidate):** `compress` no longer requests permission before staging, and `tools.compress.permission` defaults to `"allow"`. `"deny"` still leaves compress unregistered. `"ask"` remains accepted and now behaves as `"allow"`, as it already did for extract-distill and prune. ICM now writes only `"allow"` or `"deny"` for its three tools into OpenCode's permission config, so an `"ask"` setting no longer causes approval prompts on providers that honor `ask` rules (GitLab Duo Workflow). Configuration keys, validation, prompts and persisted formats are unchanged.
- **CP-ctx-073 — retire the entry-relative over-management floor (candidate)**: Delete the numerical phase closer, its configuration/schema and phase-local entry count, projected warning, floor-close notice and prompt/reset claims. Keep tier identifiers 0/2/3, capacity/overflow authority, explicit execution, qualified terminal closure and standard-mode sunset unchanged; autonomous queue application alone may now leave a below-capacity phase open longer. Existing staging quantities/projections and the manual-entry no-reading diagnostic remain without a replacement advisory. Obsolete explicit `hardFloor` blocks use ordinary nonfatal unknown-key warnings and are ignored; remove them when adopting the candidate. No saved-state migration, cadence/mode/protection change or production adoption is included.
- **CP-ctx-070 optimize mode: whole-model management and the cache-efficient plan**: Three prompt sentences, with no code, config or threshold change.
  - The optimize mode body drops "Start from recent material unless deeper signal matters more."
  - It adds: whenever the agent manages, it prepares its whole working model; the edits remain selective; and its plan is ready to execute when the context it would leave passes the convergence test.
  - The shared *Applications set the reprocessing cost* beat, for optimize and cyclic only, now states the cache-efficient pattern: one plan that applies all the refinement the assessment warrants now. Splitting it across closely spaced applications can pay the reprocessing cost again, and warranted refinement left undone can bring the next management phase sooner.
  - Compact renders byte-identical to `61aa993`: its Structured Context Renewal already plans one renewal and applies it once, and it keeps its own batching sentence through the existing `<mode-compact>`/`<mode-standard>` markers.
  - Evidence: GPT-6.1 Sol optimize agents managed only the newest finished unit and stopped at room for the next step, so capacity exits ratcheted to 74–88%.
  - Cost: +43 o200k tokens per optimize request, +20 per cyclic request, 0 for compact.

  Contract and evidence: archived CP-ctx-070. (`lib/prompts/mode-optimize.md`, `lib/prompts/system.md`, `tests/cp070-prompt-contract.test.ts`)
- **CP-ctx-065 replay-stable notices and structured context renewal** (canonical code `61aa993`): Refusal uses stored event notices, first seen next call; allow retains request-only tails. Serving-model rules select compact, which requires refusal, prepares the whole working model with selective tools and omits floor/sunset exits. Execute gains optional `continuity` in every mode, compact empty close below capacity and the operator's approximate continuity-token line (count failure warns/omits, without changing the agent result). Reset's method moves from system prompt to its invoking Bash result, with first-presentation/undo-invoker checks. Notices gain a separate accounting category and first-reading subtraction; context notices take configured user-message protection but are not authored turns. Confirmed deletion rebuilds non-native-compacted numbering/maps. Corroborated Claude 5+ gains a modern class default; scoped debit guarding restrains impossible relief, not coherent mispricing or proof of thinking retention. No package/lock change or automatic future-Claude mode rule. Contract and carried limits: archived CP-ctx-065 Rev37. (`request-mode.ts`, `stored-notices.ts`, `notice-delivery.ts`, `reset-carrier.ts`, `message-ids.ts`, `removal-guard.ts`, `execute.ts`, `notification.ts`)
- **CP-ctx-067 Part A — protection by configuration; by default only user messages are protected**: Every protection is now a setting, and the shipped defaults protect only user-authored messages. The two protections that were hard-wired become top-level booleans beside `protectedUserMessages`, both defaulting to `false`: `protectedCompressedBlocks` (when true, pruning a block or naming it in compress's `replace` needs `icm-cmd promote bN` first) and `protectedDistilledOutputs` (when true, extract-distilling or pruning an already-distilled tool output or Task-return region needs a promote first); each layers like `protectedUserMessages`. The default tool-name lists `tools.settings.protectedTools`, `tools.compress.protectedTools` and `commands.protectedTools` (`/icm sweep`) become `[]`. Unprotected content is managed directly with nothing to promote, and promoting it answers `already eligible` without minting a grant; protected content behaves exactly as before. The system prompt's promote paragraph and the `body-protected` legend now describe only the kinds configured as protected, the command list says "content", and the context map omits its `body-protected` column when no relation it counts is configured. With every protection on, the prompt renders as before apart from that one word. `/icm context` and the session log's `Protection (effective)` record disclose the two new keys. Unchanged: `protectedUserMessages`, the instruction-being-executed guard, `protectedFilePatterns`, the step hold, promotion (`contextAwareness.promotion.enabled` keeps its meaning), the requirement to name a block in `replace` to rewrite it, and overflow's storage-only tier. Ordinary-use costs, accepted: prune of a `write`/`edit` output removes its record from context (Git and session storage keep it); a compress range folds a Task return's message unless it is preserved (the management-entry notice says so); repeated rewrites of a block or distilled output can lose detail. Restoring the previous behavior means configuring it: the seven-tool body and sweep lists, `task` in the compress list, and both keys `true`. A build without Part A warns on the two new keys as unknown. These init-only config changes require a restart. (`lib/config.ts`, `lib/messages/body-protected.ts`, `lib/messages/inject.ts`, `lib/messages/observation-spine.ts`, `lib/messages/topology-adapter.ts`, `lib/commands/promote.ts`, `lib/commands/enumerate.ts`, `lib/commands/context.ts`, `lib/effective-protection.ts`, `lib/tools/`, `lib/hooks.ts`, `lib/prompts/`, `icm.schema.json`, `README.md`)
- **CP-ctx-066 capacity-management guidance and overflow follow-up**: The shared prompt now prices management by application rather than by depth: applying a queue — by `execute-management` or by overflow protection — can make the next request reprocess the whole conversation, wherever the changes sit. Its *Sequence by reprocessing cost* beat becomes *Applications set the reprocessing cost*: one plan's warranted operations belong in one application, position (`pos ~N%`, topology bands) tells the agent where content sits, and the recent-target tie-break is retired. *Choose by reach* looks across the whole context. Under capacity pressure the recovery horizon moves from enough capacity "for it to proceed" to enough to work effectively on the work ahead, weighed against what that work needs kept; the optimize mode's capacity-entry sentence and the `execute-management` description replace "for the work to proceed" with "to keep working effectively", the standard the cyclic mode already sets. The convergence test asks about the work ahead rather than the next task, and the retention reversal applies once capacity constrains current or future work rather than only once it blocks it. The *Capacity-threshold* definition adds that the status line's headroom runs to the model input limit and that a capacity phase opens before it is used up; no threshold figure is added. Review-gate retention covers only what the saved deliverable and its records do not already hold. When overflow applies the staged queue and that alone brings the projected request below the capacity-threshold, its directive now offers to keep working first, if the work ahead fits well within the margin, and then another application, weighing its reprocessing cost. Whenever overflow applies the queue, its queue-applied line now says that nothing remains staged. Position-hint comments and the `positionHints` schema description no longer describe position as a cost. Unchanged: the cyclic mode prompt, protection and promotion, thresholds, the overflow mechanism and the phase lifecycle. `system.md` gains 52 words net, which every managed request carries. (`lib/prompts/system.md`, `lib/prompts/mode-optimize.md`, `lib/prompts/execute-management.md`, `lib/messages/overflow-protection.ts`, `lib/config.ts`, `lib/messages/utils.ts`, `lib/state/types.ts`, `lib/commands/enumerate.ts`, `icm.schema.json`)
- **CP-ctx-054 relation-scoped protection and merge semantics**: `tools.settings.protectedTools`, `tools.compress.protectedTools`, and `commands.protectedTools` independently govern body management, compress anchoring, and `/icm sweep`; tool-name lists replace rather than accumulate across config layers, while `protectedFilePatterns` remains additive. Compatibility cost: a prior custom list such as `["mytool"]` no longer means defaults plus custom; restate every desired member. Async Task returns follow the same per-relation representation independence as sync outputs. These init-only config changes require a restart. (`lib/config.ts`, `icm.schema.json`, `README.md`)
- **CP-ctx-054 ordinary costs and limits**: compress may incur temporary whole-message retention when one held output shares a message with eligible siblings; sweep skips metadata-unknown outputs only when an active protection predicate needs the missing fact; removing a tool from body protection may add token-count capture or estimate work for that output. These are bounded costs of truthful, fail-closed protection rather than new management actions.
- `icm-cmd context-status` and `icm-cmd init-management` now distinguish a missing token reading from a missing model limit, withhold checkpoint-distance numbers until resume accumulation can be derived, and disclose when a successful management entry lacks an entry-relative hard-floor basis. Both commands remain read-only with respect to context accounting; `init-management` retains its existing management-state writes. (`lib/commands/context-status.ts`, `lib/commands/init-management.ts`)
- Context usage, system-prompt mode, operational injection, overflow's post-withholding critical-state recomputation, and `init-management` now consume the shared enrolled policy rather than independently re-resolving agent/model/global precedence. Overflow projection and candidate selection remain global and unchanged.
- `disabledAgents` remains a subagent-only hard-off list; all agents are managed by default, the primary remains managed, and an override cannot re-enable a listed subagent.
- If normal enrollment or cold legacy recovery has no authoritative agent identity, ICM emits a bounded invariant warning and leaves the session outside managed enrollment/recovery without assigning a fallback policy. A later authoritative `chat.message` may enroll normally.

### Fixed
- **CP-ctx-079 log-maintenance reporting and false-hold convergence**: Log-maintenance failures, from the automatic sweep at load and from `icm-cmd log-sweep`, are now reported through OpenCode's host log (service `icm.log-maintenance`) whether or not `debug` is on, with no fallback to the raw console, so they no longer write over the TUI. `icm-cmd log-sweep --status` reports a failed host-log delivery in the serving process. A read, open or stat failure on a snapshot original is recorded as a retryable `io-failure` observation instead of divergence, and a later sweep clears it only after verifying the full archive and its recovery pair with no originals left. Records the previous build wrote for wholly unreadable originals are recognized by a strict match on their generated wording and treated as retryable. Measured divergence, collisions, unknown reasons and other malformed entries keep their holds. The registry is reloaded and merged just before it is saved, which narrows the overlap race without removing it: concurrent saves can still drop or resurrect an observation. A file that disappears inside the confined log tree during a sweep counts as absent rather than failed, and path-identity mismatches report the expected and resolved paths. Status and archive-reader wording no longer claims escalation or that quarantined generations are unarchived. No new store, config key, command, dependency or retention rule; the sweep lock remains economy-only. (`lib/log-maintenance/reporting.ts`, `quarantine.ts`, `reconcile.ts`, `archive-writer.ts`, `daily-logs.ts`, `path-confinement.ts`, `sweeper.ts`, `lib/commands/log-sweep.ts`, `index.ts`, `lib/ipc-server.ts`, `scripts/templates/archive-reader/`)
- **CP-ctx-078 per-agent tool rules (candidate)**: ICM now works out which of its tools OpenCode's configuration removes for each agent, built-in or configured. It reads OpenCode's merged config the first time it needs the answer, after every plugin's `config` hook has run, and evaluates the global and agent rules as OpenCode's `Permission.disabled` does. The old reader looked only at the project's `opencode.json`, for an `agents.<name>.tools` shape OpenCode does not use, so it never found a rule. An agent whose rules remove all three staging tools, such as a `"*": "deny"` allow-list, no longer receives ICM's management prompt or its management entry directive; status lines, including the phase indicator, and the phase-close notice continue. Session and request overrides are not read. (`lib/config.ts`, `lib/state/reset-eligibility.ts`, `index.ts`, `README.md`)
- **CP-ctx-072 Linux readiness (candidate):** Snapshot/archive and daily-log authorizations carry creation time as well as device and inode, distinguishing recycled-inode successors without treating ICM's own hardlinks or timestamp updates as replacements. Mixed creation-time availability refuses; two unavailable creation times retain the device/inode fallback (DD-4(a), pending the maintainer's confirmation). Sweep completion logs count encountered zero-birth comparisons without changing saved state. The canonical and legacy launchers select Bun mode only for their CLI child; the package declares `icm-cmd` and an OpenCode `>=1.3.14` installer floor. One process-wide canonical log root follows ancestor links, refuses a linked ICM leaf, and disables logging rather than context management when that root is unavailable after config loading. Optional default-config template creation warns with its path and error code instead of aborting startup; existing parsing, validation and later config layers are unchanged. A missing `context/` is an empty index, not a sweep failure; populated staging remains accounted for. Fresh POSIX log/state leaves and logging's recreated directories are `0700`, without tightening existing permissions. Test temp roots are private and UID-specific on POSIX; Windows behavior is preserved. Context-management prompts, configuration keys and saved/archive formats are unchanged.
- **CP-ctx-069 the legacy counter reuses one tokenizer**: On routes counted by the legacy Claude-2 counter — including Opus 5.5 and Sonnet 5.5 **before CP-ctx-065's modern class default** — every request ICM prepared during a management phase stalled for roughly 13–190 s, and the stall froze every other session in the same OpenCode process. The library's `countTokens` built a new tokenizer from its ~696 KB rank table on every call (~27 ms), and the management census counts each context unit twice per request. `countLegacyBody` now builds one instance from the library's own `getTokenizer()` on its first non-empty count and reuses it for the life of the process, encoding exactly as `countTokens` does (NFKC normalization, every special token allowed). Every count is identical — checked on edge cases, every `lib/` source file, and 8.3 MB of saved real context counted singly and joined — so the counter's identity, persisted epochs, routing and failure policies are unchanged. Counting a 614K-token Opus 5.5 context twice fell from about 70 s to about 0.4 s in a local run. Cost: the instance (tens of MB) stays in memory in each process that makes a legacy count; a process that never does pays nothing. (`lib/accounting/legacy-body-counter.ts`)
- **CP-ctx-068 restart fidelity**: A resumed OpenCode process now continues a session as the process that started it would, from evidence ICM already saves or OpenCode already stores. No saved field, config key, version or prompt text is added. Four repairs:
  - **Checkpoint accumulation survives a same-model restart.** ICM saves the effective accumulation anchor (`lastTokenCount - accumulationCounter`, floored at 0), rather than the raw anchor, for legacy and modern arithmetic alike. It saves a modern post-management hold too. The first ordinary counted step after the restart, held or clean, rebuilds the counter. A request-mismatch freeze keeps that rebuild. Reset settlement, overflow entry, late capacity entry, checkpoint fire and capacity entry cancel a pending rebuild, so a completed reset cannot be resurrected. A full fork transfers a modern hold and its reasoning carry.
  - **The first resumed reading is no longer read as a model change.** With no reading accepted yet in the process, a new reading of the saved configured model continues the restored counter epoch when every reading between the two carries that model, and either the reading's own request record agrees or the current request maps the same name to the saved API model. Staged operations therefore stay valid. `/icm sweep` admits its owner against the binding it is about to install, and sets a missing count so its hold arms.
  - **A processed compaction is recognised at restore.** A compaction counts only once its summary has finished without error under a compaction request. Restore decides from the saved entries' authoring times, and the hidden history that timeless entries name, whether the saved state predates the latest compaction. Enrollment, system-hook recovery and `/icm` temporary state run the compaction check before installing. Resuming a once-compacted session therefore no longer erases and re-saves its managed state. `/icm sweep` processes the compaction first, and while a summary is unfinished it replies `Nothing swept: a compaction is in progress; run /icm sweep again when it finishes.`
  - **`init-management` is no longer locked out after an interrupted phase.** When the saved state shows the command's phase open beside a current-epoch init-control record, a fresh process returns the latch the lost phase consumed. Live mutation-lane recovery keeps QF-4's path.

  Accepted residuals, kept as they were: one resumed step nets its change in either direction; the near-limit notice can repeat once after a restart; and a session reset after a compaction re-zeroes counters again on a later restart without erasing anything. (`lib/state/persistence.ts`, `lib/state/state.ts`, `lib/messages/sync.ts`, `lib/state/phase-lifecycle.ts`, `lib/state/reading-provenance.ts`, `lib/state/compaction-timestamp.ts`, `lib/state/compaction-witness.ts`, `lib/enrollment.ts`, `lib/hooks.ts`, `lib/messages/overflow-protection.ts`, `lib/commands/sweep.ts`, `lib/fork.ts`)
- **CP-ctx-066 step-hold visibility**: `icm-cmd enumerate` showed outputs still inside the 4-step hold as `no ref (address evicted)`: the observation spine looked tool parts up by object identity after `applyManagement` had replaced them with copies, so no occurrence carried a step. The lookup now keys on message ID and part ID, so a held output reads `protected: … (step)` while a genuinely evicted output still reads `no ref (address evicted)`; a call ID that labels several presented parts gets no step. An output the tool cache admitted before its hold applied (during a reset, or before an undo) keeps the body tools' existing guards, and `enumerate` adds only its compress hold. Extract-distill and prune refuse a held output with promote's existing text ("delivered too recently to manage — step protection clears on its own; no action needed.") instead of "no matching tool output"; compress's empty-range refusal names the first message a known step hold retains; and promote decides the hold from the tool call's own step, as the tool cache does, giving its not-addressable text when that step is unknown rather than treating it as held. (`lib/state/utils.ts`, `lib/messages/observation-spine.ts`, `lib/messages/topology-adapter.ts`, `lib/hooks.ts`, `lib/commands/enumerate.ts`, `lib/messages/step-hold.ts`, `lib/tools/manage-rejects.ts`, `lib/tools/distill.ts`, `lib/tools/prune-shared.ts`, `lib/commands/promote.ts`, `lib/tools/compress.ts`)
- **CP-ctx-057 region composition feedback, body-tool integrity refusal, and queue diagnostics**: A compress staged after region body work now reports composition in the message domain — a queued extract-distill whose callback message the range removes, and a queued prune inside an explicitly preserved callback — decided against the range's actual removal and preserve sets rather than its span, so a range that merely crosses a callback surviving on protection, retryability, or another anchor stays silent. The eight shipped composition notes across both helpers are restated as facts: four rewritten, four deleted, so neither helper instructs the agent in protocol the standing prompt already single-homes. Both body tools now ask the evidence question the canonical writer has always asked — a region ref whose stored record contradicts its current callback is refused after S-body authority and before any body is read or staged, leaving the slot's evidence and prior journal rows untouched, so a refused operation cannot remint evidence over retained history. A failed queue commit logs a bounded `errorMessage` beside its existing `error` field, recovering a cause that `JSON.stringify` drops from an `Error` and that the logger's object gate can drop entirely. Stale region-liveness comments that denied a live draft producer, an installed journal, and persisted region stores are corrected, and one membership rationale is narrowed to the warrant that actually holds. This establishes no accounting or quarantine parity, completes no global CP-040 claim, and does not assert that all async-region defects are closed; coordinate-based accounting under byte drift remains an open, separately owned question. (`lib/tools/queue-result.ts`, `lib/tools/compress.ts`, `lib/messages/target-classification.ts`, `lib/tools/distill.ts`, `lib/tools/prune-shared.ts`, `lib/state/staged-queue.ts`, `lib/messages/async-task-return.ts`, `lib/state/bind.ts`, `lib/tools/execute.ts`)
- **CP-ctx-056 validator/producer coherence in persisted ICM state**: Six bounded repairs where a validator and the producer it guards disagreed about what a record must carry. An async region whose source Task carries no call identifier is now refused **at bind**, before the evidence is appended, with a dedicated error naming the agent's own ref — the floor sits at bind because healthy overflow binds and installs synchronously without passing the pre-save gate. The async-region validator now requires the commit and authored-key fields replay and fork actually consume, without touching the commit-kind set the compression-record validators share. A **present** but malformed `compressSummaries` collection on the version 0–5 route is refused with a field path and shape reason instead of being silently filtered away, leaving the v6 entrance's existing strict normalizer unchanged. A present inherited reading whose `time.created` is unusable throws a fixed value-free error rather than collapsing into "no reading". The checkpoint epoch is admitted as a non-negative safe integer at both of its sites through one shared predicate, ending a split in which the top-level gate accepted values the nested twin refused. A discarded carryless baseline now marks persistence pending, so the next coalesced save omits the stale baseline. No persisted version, field meaning, or token accounting changes. (`lib/state/bind.ts`, `lib/state/migration.ts`, `lib/state/persistence.ts`, `lib/state/output-authority-transaction-candidate.ts`, `lib/state/state.ts`, `lib/state/utils.ts`, `lib/token-utils.ts`)
- **CP-ctx-054 sweep and compress protection coherence**: `/icm sweep` now honors command, user, file, and governing step protection with categorized skip reporting and fail-closed metadata handling. Compress now applies file-pattern and step holds to sync outputs and classified async callbacks, including after cache eviction, and its empty-range result names every retaining cause without collapsing holds into relation protection. (`lib/commands/sweep.ts`, `lib/tools/compress.ts`)
- **Legacy overflow base after modern management (CP-ctx-053)**: Both projection consumers now use the validated legacy counterpart of a modern-derived count, instead of validating the counterpart and then using the modern value. Independent charge clamping, reasoning carry, and all seven projection terms are unchanged. Unequal-count tests in both directions reject both modern-value substitution and `max(modern, legacy)`; missing or invalid modern pairs still fail before dispatch. (`lib/messages/overflow-protection.ts`, `tests/ordinary-body-integration.test.ts`)
- **GPT-successor overflow routing**: Adapted CP-055 `5c87dc5` so GPT-6 and later numbered successors use the existing `o200k` counter rather than falling through to UTF-8 byte counting. GPT-3.5/4, Claude, o-series boundary matching, and unknown-model fallback behavior are preserved. This routing repair does not establish exact GPT-6 server-tokenizer parity. (`lib/token-utils.ts`, `tests/reasoning-token-overflow.test.ts`)
- **Owning-request application fence (CP-ctx-053 follow-up)**: Explicit execute uses its own assistant-message preparation evidence and actual response, not global model metadata that auxiliary hooks can overwrite. An unresolved historical reading cannot authorize a newly exact request through same-alias fallback; unchanged exact API models still support in-response management. No-ID operation remains available only as unresolved provider/alias continuity, with a one-reading fence on exact-to-unresolved downgrade. Sweep declines unmeasured unbound anchors and newer admitted requests whose owner is not yet present. The existing queue, persistence, attribution and overflow mechanisms remain in place. (`lib/state/reading-provenance.ts`, `lib/tools/execute.ts`, `lib/commands/sweep.ts`)
- **Reading-specific model provenance (CP-ctx-053 Phase A)**: Exact identity now comes only from forward preparation evidence carrying the processor-owned optional `chat.params.assistantMessageID`, or a validated saved binding for that same accepted usage reading. Current catalog/request aliases and sticky-baseline anchors cannot relabel historical readings. ICM retains at most 32 transient observations and persists one accepted binding atomically with its epoch, including same-epoch reading changes. Missing host metadata uses unresolved legacy fallback; conflicting evidence invalidates exactness. Restart and fork validate actual reading coordinates, conservatively retire unverified accumulation, and preserve managed representations and dormant stats. Mandatory currency sanitation is no longer undone by request-mismatch decision freezing. No body arithmetic, package/lock, prompt/config, deployment, or model-admission change. (`index.ts`, `lib/state/reading-provenance.ts`, ordinary accounting/persistence/fork/lifecycle paths)
- **Compress argument-shape validation**: Removed the duplicated prose argument schema that depicted `preserve` and `replace` under `content`. Calls containing nested `content.preserve` or `content.replace` now fail before session fetch or queue mutation and direct the caller to the top-level fields; correctly shaped top-level calls are unchanged. (`lib/prompts/compress.md`, `lib/tools/compress-utils.ts`)
- **First-request resume accounting**: With automatic compaction disabled, a resumed process no longer loses its first available context reading and overflow boundary merely because the later system-transform had not yet supplied raw model limits. The same prerequisite refreshes stale limits before accounting on an in-process model switch; the prior model's numerator remains a documented one-request tokenizer trade. (`lib/hooks.ts`)
- A zero effective accumulation interval now reports `No accumulation checkpoint is scheduled for the effective <mode> mode.` instead of presenting a misleading `~0K` checkpoint estimate.
- **PowerShell-safe agent CLI address**: Agents now invoke the session controls through the cross-platform `icm-cmd` basename (`bin/icm-cmd` / `bin/icm-cmd.cmd`), avoiding PowerShell's built-in bare `icm` alias while retaining the legacy wrappers unchanged. (`lib/cli.ts`, `lib/messages/inject.ts`, `lib/prompts/`)
- **Turn-completion and staged-queue lifecycle**: Management phases now distinguish completed assistant outcomes from live tool continuations, grade terminal evidence by whether it can safely discard queued work, and bind that evidence to intervening management activity. Pending operations survive intermediate assistant/tool steps until explicit execution, Tier 1 cannot discard a nonempty queue, reset uses the minimum passive-close mapping needed by CP-036, and a partial replay failure retains only the untouched suffix while snapshotting applied effects and rethrowing the original error. (`lib/hooks.ts`, `lib/messages/inject.ts`, `lib/state/`, `lib/tools/`, `lib/commands/`)

## [2026-03-08] — Phase 1: Subagent Context Management

### Added
- **`Map<sessionID, SessionState>` per-session state isolation**: Replaces singleton `SessionState` with a Map keyed by session ID. Each managed session gets independent state — prune sets, compress summaries, context awareness, turn counting, and model limits are fully isolated. Primary session is always managed. Subagent sessions are managed only if their agent name appears in `enabledAgents`. Memory cost ~2-5KB per managed session. (`index.ts`)

- **`contextAwareness.enabledAgents` config option**: `string[]` listing agent names that should receive ICM context management as subagents. Default `[]` = primary agent only (backward compatible). Added to `ContextAwarenessConfig` interface, `VALID_CONFIG_KEYS`, `defaultConfig`, `mergeContextAwareness()`, `deepCloneConfig()`, `validateConfigTypes()`, and JSON schema. Startup-time config — requires process restart to change. (`lib/config.ts`, `icm.schema.json`)

- **`getState(sessionID)` resolver for tool factories**: `PruneToolContext.state` replaced with `PruneToolContext.getState: (sessionID: string) => SessionState`. Tools call the resolver with `toolCtx.sessionID` to get the correct per-session state. Throws with diagnostic info on unknown session (fail loud). The destructure-site pattern (`const state = ctx.getState(sessionId)`) means all ~41 downstream `state.` references in compress.ts and prune-shared.ts work unchanged. (`lib/tools/types.ts`, `lib/tools/compress.ts`, `lib/tools/prune-shared.ts`, `index.ts`)

- **Agent detection via `output.message.agent` (H1 fix)**: `chat.message` handler uses `output.message.agent` (resolved agent name from OpenCode's prompt pipeline) as primary source, with `input.agent` as fallback. Defense-in-depth backfill in `messages.transform` from `lastUser.info.agent`. (`index.ts`, `lib/hooks.ts`)

- **`agentName` field on `SessionState`**: Cached agent name from `chat.message` hook, used for enablement checks and compaction-restart recovery. Persisted to disk alongside `isSubAgent` for session recovery. (`lib/state/types.ts`, `lib/state/persistence.ts`)

- **Compaction-restart recovery in `system.transform`**: When the sessions Map is empty (process restarted during compaction) and only `system.transform` fires (no `chat.message`, no `messages.transform`), the handler attempts to restore from persisted state. If persisted state exists and the session was managed (primary or agent in `enabledAgents`), the Map entry is recreated. (`lib/hooks.ts`)

- **`restoreFromPersistence()` function**: Separated from `ensureSessionInitialized` for direct use in `chat.message` handler and compaction-restart recovery. Restores prune sets, compress summaries, context awareness state, message refs, and agent metadata from persisted JSON. (`lib/state/state.ts`)

- **Config hook auto-populates `primary_tools_allow`**: When `enabledAgents` is non-empty, the ICM config hook adds `experimental.primary_tools_allow` to OpenCode config — a `Record<string, string[]>` mapping each enabled agent to the list of ICM tools (distill, compress, prune). This tells OpenCode to exempt those agents from `primary_tools` denial. (`index.ts`)

- **State barrel re-export of utils**: `export * from "./utils"` added to `lib/state/index.ts` so `isSubAgentSession` is accessible from `index.ts` via the state barrel. (`lib/state/index.ts`)

### Added (OpenCode companion change)
- **`primary_tools_allow` config option in OpenCode**: New `experimental.primary_tools_allow` field — `Record<string, string[]>` mapping agent names to tools they should retain access to despite `primary_tools` denial. Two enforcement points in `task.ts`: (1) session permissions — filtered deny rules, (2) prompt tools visibility — filtered `{tool: false}` entries. (`packages/opencode/src/config/config.ts`, `packages/opencode/src/tool/task.ts`)

### Changed
- **Hook handlers accept `sessions: Map` instead of `state: SessionState`**: `createSystemPromptHandler`, `createChatMessageTransformHandler`, and `createCommandExecuteHandler` all refactored to take the sessions Map. State is resolved per-session at handler execution time. (`lib/hooks.ts`)

- **`checkSession` simplified**: Removed `client` parameter (no longer calls `isSubAgentSession`), removed session-change detection logic (unnecessary under Map model — each Map entry is session-specific). Now only handles compaction detection and turn counting. (`lib/state/state.ts`)

- **`ensureSessionInitialized` refactored**: Removed `client` parameter and `isSubAgentSession()` call (subagent detection moved to `chat.message` handler). `messages` parameter made optional. Under the Map model, this function is primarily a safety-net for tool code — returns early when `sessionId` matches (which it always does for Map-resolved state). (`lib/state/state.ts`)

- **`chat.message` handler expanded**: Now creates Map entries for enabled sessions (primary always, subagents if in `enabledAgents`), caches agent name from `output.message.agent`, calls `isSubAgentSession()` for enablement gating, and loads persisted state via `restoreFromPersistence`. Previously only cached `variant`. (`index.ts`)

- **Command handler uses temporary state for non-managed sessions**: `/icm` command creates a temporary `SessionState` without adding to the sessions Map when the session isn't ICM-managed. Prevents commands from bypassing the enablement gate. (`lib/hooks.ts`)

### Fixed
- **H2: Internal-agent signature check before model limit caching**: In `createSystemPromptHandler`, the `INTERNAL_AGENT_SIGNATURES` check now runs BEFORE caching `modelContextLimit` and `usableCapacity`. Previously, title generator and summarizer models (which use small context windows) could overwrite the real session's cached limits, causing incorrect utilization calculations for the rest of the session. (`lib/hooks.ts`)

- **Persistence not loading on process restart via `chat.message`**: The handler set `state.sessionId = sessionID` before calling `ensureSessionInitialized`, which caused the early-return guard (`if (state.sessionId === sessionId) return`) to fire — skipping persistence load entirely. Fix: replaced `ensureSessionInitialized` with direct `restoreFromPersistence` call. (`index.ts`)

- **Compaction-restart double disk read**: The `system.transform` recovery path created a throwaway state, called `restoreFromPersistence` to check if persisted data existed, then created a second state and called `restoreFromPersistence` again. Collapsed to a single state object and single `restoreFromPersistence` call. (`lib/hooks.ts`)

- **`getState` defensive fallback created deficient state silently**: The resolver previously created a bare `SessionState` on-the-fly with no persisted data loaded, logging only a warning. Tools would then operate against empty prune tracking (re-pruning content, miscalculating savings). Changed to throw with full diagnostic info (session ID + managed session list). A missing Map entry indicates a hook ordering violation, which should fail loud. (`index.ts`)

- **`/icm` command handler enablement gate bypass**: The command handler created permanent Map entries for any session via `createSessionState()` + `sessions.set()`. If `/icm` ran in a non-enabled subagent session, the entry persisted — subsequent `chat.message` calls saw it as "existing" and only updated variant, effectively bypassing enablement checks. Fix: temporary state without Map insertion. (`lib/hooks.ts`)

### Fixed (OpenCode companion change)
- **Scoping bug in `primary_tools_allow` enforcement**: `primaryToolsAllow` was declared inside an `iife()` closure in `task.ts` but referenced outside it for prompt tools filtering. `const` is block-scoped to the callback — the outer reference would throw `ReferenceError` at runtime. `tsgo` (Go-based TypeScript checker) failed to catch this. Fix: moved declaration to the `execute` function scope. (`packages/opencode/src/tool/task.ts`)

- **ICM config duplication — `enabledAgents` in wrong file**: Agents creating the `enabledAgents` config wrote a new `icm.json` (6 lines) instead of editing the existing `icm.jsonc` (76 lines). If ICM resolves `.json` before `.jsonc`, the sparse file would shadow the full config. Fix: merged `enabledAgents` into `icm.jsonc`, deleted duplicate. (`icm.jsonc`)

### Design Notes
- **Backward compatibility**: With empty `enabledAgents` (default), behavior is identical to the pre-change singleton. Subagent sessions never get Map entries → `messages.transform` and `system.transform` return early → no processing. `primary_tools_allow` is not populated → no tool visibility changes.
- **C1 fix elegance**: Both `compress.ts` and `prune-shared.ts` destructure `state` from `ctx` at function top. Changing the interface to `getState` and resolving at the destructure site (`const state = ctx.getState(sessionId)`) means ALL ~41 downstream `state.` references work unchanged via the local variable. Only 2-3 lines changed per file despite the interface change.
- **Map entry lifecycle**: Entries created in `chat.message` (normal flow) or `system.transform` (compaction-restart recovery). Never deleted (Phase 1 — memory cost acceptable). `/icm` command uses temporary state without Map insertion.
- **Validation**: Associate-Opus and Associate-ChatGPT independently reviewed all 11 changed files. No CRITICAL issues. Four HIGH/MEDIUM findings fixed (persistence loading, double disk read, getState fallback, command gate bypass). Architecture, state isolation, backward compatibility, and tool factory pattern confirmed sound by both reviewers.
- **ICM commits**: `264967e` (Phase 1 core — 11 files, 293+/61-), `a730512` (4 validation fixes — 2 files, 25+/26-). Branch: `feature/subagent-support`.
- **OpenCode changes**: the matching subagent change and a scoping fix, made in the maintainers' OpenCode 1.x build.
- **Prompt.ts discovery — Change 2b is dead code**: `SessionPrompt.prompt()` replaces session permissions entirely. Permissions set during `Session.create()` are overwritten. Only the tools map in the prompt call controls enforcement.
- **`MCP.tools()` is session-agnostic**: `resolveTools()` calls `MCP.tools()` without session or agent parameters — tools are globally registered. `primary_tools_allow` only prevents *denying* tools; tool *registration* depends on ICM's MCP server being connected and its config hook injecting the system prompt for the subagent session.
- **Phase 3 not blocked**: Current `primary_tools_allow` maps every enabled agent to the same tool list. Phase 3's per-agent `denyTools` config will differentiate — the underlying OpenCode shape (`Record<string, string[]>`) already supports per-agent tool lists.

---

## [Sessions 50-52] - 2026-03-03 — SPEC v2.5 Phase Boundary Design Implementation

### Added
- **Management cycle counting with cross-session persistence**: `managementCycleCount` field tracks how many management cycles the session has entered. Persisted across sessions via `persistence.ts`; NOT reset on compaction (management experience carries forward). `phase3Active` scaffolding field added (always false — Phase 3 trigger is deferred). (`lib/state/types.ts`, `lib/state/state.ts`, `lib/state/persistence.ts`, `lib/state/utils.ts`)

- **Cycle-conditioned Phase 1/Phase 2 notices**: Management-phase entry notice varies by cycle count. Phase 1 (cycles 1-3): full onboarding with purpose-first gate, four diagnostic properties, convergence test, conservation hierarchy, and tool guidance. Phase 2 (cycle 4+): abbreviated notice recognizing the agent has internalized the framework — focuses on "continue refining" rather than re-teaching. Notice text in `buildContextStatus()` sourced from SPEC §5.1/§5.2. (`lib/messages/inject.ts`)

- **Signal-quality markers on prunable-tools list**: `getItemHint()` function tags each prunable item with content-type hints: `[build output]`, `[file listing]`, `[file content]`, `[prior distillation]`, `[command output]`, `[search results]`. Bootstraps agent categorization without requiring full content analysis — addresses SPEC §6.6 (bootstrap problem). (`lib/messages/inject.ts`)

- **Management-aware prunable-tools headers**: `wrapPrunableTools()` takes `inManagementCycle` parameter. During management phase: "MANAGEMENT PHASE. Review remaining items against the work ahead. Orient to purpose before managing." During work phase: "No action is needed unless context management would serve your current work." Two distinct behavioral frames per SPEC §5.10. (`lib/messages/inject.ts`)

- **Context Optimization Framework (§5.6a)** in system prompt: Purpose-first gate ("orient to purpose before managing"), four diagnostic properties (signal purity, informational sufficiency, structural coherence, trajectory alignment), convergence test ("could you do your best work with exactly this context?"), optimization-plateau recognition ("effect, not a goal"), and constructive process framing. ~25 lines of new prompt text representing the core behavioral philosophy. (`lib/prompts/system.md`)

- **Conservation hierarchy (§5.7)** expanded: Distill-compress-prune hierarchy now includes signal-quality heuristic — "trivial outputs with no knowledge to extract should be pruned directly." Distinguishes noise (prune) from signal (distill). (`lib/prompts/system.md`)

- **Anti-redistillation (§5.8)** and **anti-summary-drift (§5.9)** in distill prompt: Explicit instruction that previously distilled content should not be re-distilled (each pass loses specificity). Epistemic integrity preservation: constraints verbatim, decision rationale, uncertainty markers, provenance. (`lib/prompts/distill.md`)

- **False coherence warning (§5.9a)** in compress prompt: Warns that "a smoothly written summary can mask lost specificity" and that compressed blocks with false coherence are "more dangerous than an imperfect distillation — the original conversation is permanently gone." (`lib/prompts/compress.md`)

- **New config keys**: `overManagementFloor` (threshold below which hard-floor exit fires, default 40), `phase2CycleStart` (cycle at which Phase 2 notices begin, default 4), `phase3TargetRange` (scaffolding for future Phase 3 target utilization, default [25,40]). All in config interfaces, defaults, validation, merge, deep clone, and JSON schema. (`lib/config.ts`, `icm.schema.json`)

- **D3 post-cycle observability**: Cooldown message now includes "Management cycle N complete." before the work-phase transition text. Cycle number + exit percentage logged at info level. First step toward per-cycle metrics. (`lib/messages/inject.ts`)

- **Debug invariant checks**: `logger.warn` assertions at strategic points — stale `turnBoundaryExit` detection in hooks.ts (fires when turnBoundaryExit=true but managementPhaseActive=false), unconsumed `cooldownPending` detection in inject.ts (fires when cooldownPending survives the inject pipeline). Runtime anomaly detection without production crashes. (`lib/hooks.ts`, `lib/messages/inject.ts`)

- **Exit-hierarchy pure function + 32 deterministic tests**: Extracted `evaluateExitCondition()` into `lib/state/phase-transitions.ts` — a pure function that evaluates the three-tier exit hierarchy (hard floor / turn-end closure / sunset) given state inputs. hooks.ts calls the function and applies the result. `tests/phase-transitions.test.ts` exercises 32 scenarios covering Phase 3 guard, Path A (above threshold), Path B tiers 1-3, tier priority interactions, and edge cases (boundary values, custom thresholds, stale signals). All pass. (`lib/state/phase-transitions.ts`, `tests/phase-transitions.test.ts`, `lib/hooks.ts`)

### Changed
- **Mode prompts fully replaced**: `mode-cyclic.md` replaced with SPEC §5.6 content (cyclic management lifecycle phases, conservation hierarchy, phase-boundary onboarding, explicit management-phase instructions). `mode-active.md` replaced with SPEC §5.6b content (boldface "without environmental capacity signals" directive). Both files stripped of "Modes of Management" headers. (`lib/prompts/mode-cyclic.md`, `lib/prompts/mode-active.md`)

- **Management-phase hysteresis restructured**: Entry now gated by `isCyclicMode` (active mode uses its own path). `managementCycleCount++` on each entry. `overManagementFloor` read from config instead of hardcoded. Exit logic extracted to pure function `evaluateExitCondition()`. (`lib/hooks.ts`)

- **managementPhase default 92→90**: Both `defaultConfig` and `MODE_THRESHOLD_DEFAULTS` updated to match SPEC v2.5 default. User config already had 90. (`lib/config.ts`)

- **"trajectory-complete" terminology**: Replaced "completed task sequences" (compress), "concluded topics" / "concluded ranges" (system.md, compress.md) with SPEC v2.5's "trajectory-complete" — work whose process no longer serves the current direction. Applied across system.md, compress.md, inject.ts.

- **Nudge suppression during management**: Entire nudge block wrapped in `!inManagementCycle` guard. Prevents nudges from firing mid-management — nudges push toward management, which is already happening. (`lib/messages/inject.ts`)

- **Threshold gating fix**: `insertPruneToolContext()` continues injection when `managementPhaseActive` or `cooldownPending` even if thresholdPct drops below activation. Prevents management phase from losing injection mid-cycle when agent's management operations drop utilization. (`lib/messages/inject.ts`)

- **Near-limit fix**: `managementPhaseShown = true` now conditional on `!managementPhaseActive`. Prevents the near-limit notice from consuming the management-phase-shown flag when management is already active. Re-armed in cooldown block. (`lib/messages/inject.ts`)

### Removed
- **`lastToolPrune` from SessionState**: Dead code since Session 38 (replaced by `cooldownPending`). Removed from types.ts, state.ts, tool-cache.ts, utils.ts. Nudge counter logic preserved. (`lib/state/types.ts`, `lib/state/state.ts`, `lib/state/tool-cache.ts`, `lib/state/utils.ts`)

### Fixed
- **Compaction state safety resets**: Added `phase3Active = false` and `managementPhaseShown = false` to `resetOnCompaction()` in utils.ts. Ensures clean state recovery if compaction interrupts Phase 3 or if the management notice needs to re-fire in the next cycle. `managementCycleCount` is explicitly NOT reset — management experience carries forward across compaction. (`lib/state/utils.ts`)

- **Stale `turnBoundaryExit` signal across cycles**: Turn boundary detection now guards with `managementPhaseActive` — signal only set when management phase is active (SPEC §3.5.1). Previously, a stale signal from a prior turn could persist through cooldown and cause premature Tier 2 exit in a later cycle. (`lib/hooks.ts`)

- **Hard-floor exit missing signal consumption**: Tier 1 (hard floor) exit now clears `turnBoundaryExit` (SPEC §3.5). Without this, a stale turn-boundary signal survived hard-floor exit and could trigger Tier 2 immediately on re-entry. (`lib/hooks.ts`, `lib/state/phase-transitions.ts`)

- **`wrapPrunableTools` management header deviation**: Header text corrected from full inhibitory gate (~25 words) to SPEC §5.10's concise "Orient to purpose before managing" (~9 words). The agent has already encountered the full gate text in the entry notice — repeating it wastes injection tokens and adds cognitive noise. (`lib/messages/inject.ts`)

### SPEC Changes
- **Active-mode / cycle count clarification**: Added §2.7 scope note (managementCycleCount is cyclic-mode only), §8.5 design intent paragraph (both modes share high-signal → adaptive cues → consolidation intent; active mode's mechanism deferred), §7.4.4 comment fix. Resolves SPEC self-contradiction where comment said "increments in both modes" but code gated behind isCyclicMode. (`SPEC-icm-phase-boundary-design-v2.5.md`, `lib/hooks.ts`)

### Testing
- **Context loading test PASSED**: 13/14 checkpoints pass, 1 skipped (sunset countdown — superseded by turn-end closure, correct behavior). Verified: threshold-activated injection, 4-turn recency protection, all 3 management tools, post-management estimates, sticky hysteresis (37 points below entry), turn-end closure as primary exit, D3 cycle observability, 8-turn dormant stability. Key metrics: peak ~94% thresholdPct, ~69K tokens freed, lowest hysteresis hold ~53% thresholdPct. (`testing/ctx-load/`)

- **Test protocol updated**: Reflects three-tier exit hierarchy (turn-end closure is primary in interactive sessions, sunset is fallback), ACF baseline overhead (~50% starting utilization), SPEC v2.5 feature observation checkpoints (Phase 1 notice, signal markers, management headers, D3 observability). (`testing/ctx-load/test-prompt_context-loading.md`)

### Design Notes
- **Cross-model audit pattern**: Implementation audited by three independent agents: Principal-Partner (Opus, systematic completeness), Associate-Codex (temporal/interaction analysis — found stale-signal bugs), Associate-Gemini (character-level prompt comparison — found header text deviation). Each found distinct issues the others missed. Pattern validated for future high-stakes implementations.
- **SPEC v2.5 source**: the project's phase-boundary design specification, version 2.5 (kept in the project's design records, not in this repository).
- **Pure function extraction rationale**: Associate-Codex suggested a full state-machine refactor (centralized phase transitions). Deferred as premature — Phase 3 will introduce more transitions. Instead, only the exit-tier evaluation was extracted into a pure function (`evaluateExitCondition`) for deterministic testability without structural churn.
- **Future design considerations (from Gemini audit)**: Cycle stagnation (consecutive zero-action management cycles) identified as a potentially better Phase 3 trigger than pure utilization. System-executed consolidation tool proposed (plugin writes files from agent-specified IDs rather than agent-authored output) — saves output tokens and prevents hallucination during write. The maintainer noted system execution as "worth considering" for a future integration with ACF's state system.
- **ACF baseline impact**: Context loading test revealed ACF mandatory state reading establishes ~46-50% baseline utilization in production sessions. Test protocol updated to halve filler file requirements. This real-world constraint informs context management design — agents in ACF projects start with roughly half their usable capacity already consumed.
- **Deferred items D1-D13**: All respected. Key deferrals: D4/D5 (Phase 3 trigger/logic), D6 (context consolidation tool - depends on ACF's state system), D7 (sunsetTurns config extraction), D2 (cycle-aware cooldown variants). Phase 3 target range is scaffolded but not triggered. Active mode development deferred — cyclic mode is primary focus.
- **Implementation sessions**: Session 50 (reading phase — compacted before implementation). Session 51 (4-wave implementation: state+config → injection pipeline → prompts → build). Session 52 (cross-model audit, bug fixes, Codex recommendations, SPEC clarification, lifecycle test).

---

## [Session 44] - 2026-02-28 — Sunset Counter Lifecycle Fix

### Fixed
- **Sunset counter never advanced after successful management**: `stepsSinceManagement` counter used `lastManagementSucceeded` (per-tool-invocation lifecycle — persists until next tool call) to decide whether to reset. After any successful prune/distill, the flag stayed `true` across all subsequent non-management steps, resetting the counter to 0 every step. Sunset could never reach 6, so the management phase never exited within an agentic loop. (`lib/hooks.ts`)

  **Fix**: Combine `lastStepHadManagementTool` (per-step, recomputed every transform) AND `lastManagementSucceeded` (success filter) for counter reset. Both conditions required: this step had a management tool AND it succeeded. Sunset expiry guard also changed from `!lastManagementSucceeded` to `!lastStepHadManagementTool` — prevents sunset from firing on a step where the agent has an active management tool (even if it failed).

  **Root cause**: Session 42 commit `bb9d6cb` changed the counter reset from `lastStepHadManagementTool` (correct per-step lifecycle) to `lastManagementSucceeded` alone (wrong lifecycle — per-invocation, not per-step). The intent was correct (failed attempts shouldn't reset counter), but the implementation conflated "this step had successful management" with "the most recent management in session history was successful."

- **compress.ts missing `lastManagementSucceeded = false` at invocation start**: Prune/distill (via `prune-shared.ts` L28) set `lastManagementSucceeded = false` at invocation start ("assume failure until success proves otherwise"). Compress did not, leaving a stale `true` from a prior prune if compress then failed. Added the same pattern for consistency. (`lib/tools/compress.ts`)

### Design Notes
- **Discovery**: First real-world debug log analysis (a development session). Three independent analyses (Associate-Opus, Associate-Gemini, Principal-Partner) converged on identical root cause.
- **Impact in observed session**: Management phase stayed active for the entire agentic loop. Prunable-tools list and compress-context injected on every work-phase step. Agent behavior was unaffected (model exercised good judgment and did not over-manage), but the sunset fallback mechanism was completely non-functional.
- **Turn-end closure verified NOT a bug**: Associates initially flagged turn-end closure as broken. Principal assessment: turn-end closure correctly fires at actual turn boundary (next user message) — it simply had no opportunity to fire within a single-turn agentic loop. Turn-end is the PRIMARY exit; sunset is the WITHIN-TURN fallback.

---

## [Session 43] - 2026-02-28 — Strip Hallucinated ICM Tags from Output

### Fixed
- **Hallucinated `<icm-id>` tags appearing in visible chat output**: Models (observed on Opus 4.6, also reported on Gemini in DCP) sometimes echo injected `<icm-id>msg0000</icm-id>` tags in their own text output. Without stripping, the tag persists in context and reinforces the hallucination pattern on subsequent turns. Two-layer fix ported from DCP upstream (commit `6b09c32b`), adapted for ICM's tag format and nudge architecture:

  1. **`stripHallucinations()` in message transform** (`lib/messages/utils.ts`, `lib/hooks.ts`): Strips hallucinated `<icm-id>` tags from both text parts (`.text`) and tool output parts (`.state.output`) across all messages. Runs early in the transform pipeline — before `assignMessageRefs` and all other processing — to clean history before it's sent back to the API. Prevents the reinforcement loop.

  2. **`createTextCompleteHandler()` on `experimental.text.complete` hook** (`lib/hooks.ts`, `index.ts`): Strips hallucinated tags from the text displayed to the user. The message transform only cleans API-bound context; this handler prevents tags from reaching the UI.

### Design Notes
- **ICM-specific regex**: `/<icm-id>(?:msg\d{4}|b\d+)<\/icm-id>/g` — matches ICM's `msg0000` format (DCP uses `m0000`).
- **DCP's nudge stripping regexes (`turn_nudge`, `iteration_nudge`) are NOT ported**: DCP wraps nudges in `<instruction name=...>` XML tags; ICM injects nudges as plain text via synthetic parts. The `<instruction>` format doesn't exist in ICM, so there's nothing in that format to hallucinate.
- **Reported by user to DCP maintainer (Dan/tarquinen)**, who confirmed the fix at DCP commit `6b09c32b`. Dan noted he'd seen it primarily with Gemini; user observed it with Opus 4.6.

---

## [Session 42] - 2026-02-28 — Mode Rename, Mode Isolation, Work Phase, Turn-End Closure

### Changed
- **Mode rename**: `performance-plus-cache` → `cyclic`, `max-task-performance` → `active`. `max-coding-performance` dropped (was already a fallback to cyclic). Backward-compatible migration: old mode names accepted in config with deprecation warning via `resolveMode()`. (`lib/state/types.ts`, `lib/config.ts`, `icm.schema.json`)

- **Mode isolation**: Modes of Management section removed from `system.md`. Created separate `mode-cyclic.md` and `mode-active.md` prompt files. `renderSystemPrompt()` now concatenates only the active mode's file — agent never sees the other mode's instructions. Eliminates mode boundary navigation as cognitive load. Removed `mode-active` and `mode-cyclic` from `processConditionals` tag processing. (`lib/prompts/system.md`, `lib/prompts/mode-cyclic.md`, `lib/prompts/mode-active.md`, `lib/prompts/index.ts`)

- **"Dormant phase" renamed to "work phase"**: All prompt text, injection content, and code comments updated. "Work phase" is self-defining (active work on primary tasks) rather than requiring inference of its relationship to management phase. Eliminates semantic conflict between "be dormant" and "do intensive work." (`lib/prompts/mode-cyclic.md`, `lib/prompts/mode-active.md`, `lib/messages/inject.ts`, `lib/hooks.ts`)

- **Phase notices formatted in CAPS**: Management-phase notice now reads "MANAGEMENT PHASE" (was "context management phase"). CAPS formatting draws model attention to phase identity and phase boundaries upon instantiation. (`lib/messages/inject.ts`)

- **Cooldown→work phase transition sequence**: Cooldown message now includes "WORK PHASE. Respect phase boundaries." after the return-to-work directive. Reinforces phase transition and on-boards agent back to work phase. (`lib/messages/inject.ts`)

- **Phase boundary directive updated**: "Agents MUST respect phase boundaries" replaces "Agents MUST respect mode boundaries" in mode prompt files. Phase boundaries are the constraint agents must respect; mode boundaries are invisible (agent only sees one mode).

### Added
- `lib/prompts/mode-cyclic.md` — Cyclic mode behavioral instructions (separate file for mode isolation)
- `lib/prompts/mode-active.md` — Active mode behavioral instructions (separate file for mode isolation)
- `contextAwareness` section added to `icm.schema.json` (mode, thresholds, performanceCap — was previously absent from schema)

### Design Notes
- **Rationale (from SPEC update)**: Agents observed inappropriate tool use and failure to optimally perform in cyclic mode. Hypothesized cause: agents must infer which mode they are in while having conflicting instructions from both modes present. Mode isolation removes this cognitive load. Dormant phase terminology created semantic conflict with the intended behavior (intense work), and models had to infer phase status rather than being explicitly notified. Phase notices in CAPS serve as clear orientation signals.
- **Backward compatibility**: Legacy mode names (`performance-plus-cache`, `max-task-performance`, `max-coding-performance`) are accepted in config validation and silently mapped to new names with console deprecation warnings. No config migration required — old configs continue to work.

### Changed (Turn-End Closure)
- **Turn-end management phase closure — primary exit mechanism**: When management phase is active but below threshold (Path B), the management phase now closes when the agent's turn ends and the turn included successful ICM tool use. Turn-end is detected retroactively at the start of the next turn (new user message ID differs from stored `lastUserMessageId`). Agent in the next turn never sees the prunable-tools list — phase is closed before injection. This eliminates trickle-management across turns and limits cache invalidation to a single management turn. (`lib/hooks.ts`)

- **Three-priority exit hierarchy for Path B**: (1) Hard floor (<40%) — immediate exit, (2) Turn-end exit — new user message + previous turn had successful management, (3) Within-turn sunset — 6 non-management steps in same turn (fallback). Priority 1 always checked first. (`lib/hooks.ts`)

- **Sunset counter uses success-filtered signal**: `stepsSinceManagement` counter reset now gated on `lastManagementSucceeded` instead of `lastStepHadManagementTool`. Failed management tool attempts no longer hold the sunset counter at 0. Previously, an agent retrying a failed distill would reset the counter indefinitely, preventing sunset from ever progressing. (`lib/hooks.ts`)

- **Per-turn tracking with turn-boundary reset**: `stepsSinceManagement` and `turnHadSuccessfulManagement` reset on turn boundary detection. The sunset countdown is now strictly within-turn — it cannot span multiple user turns. (`lib/hooks.ts`)

- **1-turn management protocol in mode-cyclic.md**: Added "Plan and execute your management within a single turn — the management phase closes when you return to the user." Explicit behavioral instruction aligned with the turn-end closure mechanism. (`lib/prompts/mode-cyclic.md`)

### Added (Turn-End Closure)
- **Turn boundary detection**: Transform handler compares last user message ID to stored `lastUserMessageId`. On boundary: sets `turnBoundaryExit` signal if `turnHadSuccessfulManagement`, resets per-turn counters. Runs before `updateContextUsage` in the hook pipeline. (`lib/hooks.ts`)

- **New state fields**: `lastUserMessageId: string | null` (turn boundary tracking), `turnHadSuccessfulManagement: boolean` (success filter — accumulates within turn, resets on boundary), `turnBoundaryExit: boolean` (transient signal consumed by hysteresis). All initialized in `createSessionState`, reset in `resetSessionState` and `resetOnCompaction`. (`lib/state/types.ts`, `lib/state/state.ts`, `lib/state/utils.ts`)

- **Success tracking in compress.ts**: `turnHadSuccessfulManagement = true` set on successful compress operation, alongside `lastManagementSucceeded = true` (which was previously missing from compress — latent bug from Session 38). (`lib/tools/compress.ts`)

- **Success tracking in prune-shared.ts**: `turnHadSuccessfulManagement = true` set alongside existing `lastManagementSucceeded` on successful prune/distill operations. (`lib/tools/prune-shared.ts`)

- **Observability**: Turn-end exit debug log includes `stepsSinceManagement` at time of exit. Tool success-set debug logs added for `turnHadSuccessfulManagement` in both prune-shared.ts and compress.ts. (`lib/hooks.ts`, `lib/tools/prune-shared.ts`, `lib/tools/compress.ts`)

### Fixed (Turn-End Closure)
- **compress.ts never set `lastManagementSucceeded`**: Latent bug from Session 38 — compress operations didn't signal success to the cooldown system. In the old pre-turn-end-closure design, this meant cooldown could fire on stale state from a prior prune/distill. In the new design, this also meant compress wouldn't participate in the success filter. Fixed: compress.ts now sets `lastManagementSucceeded = true` on success. (`lib/tools/compress.ts`)

### Design Notes (Turn-End Closure)
- **Proposal document**: a formal design proposal (kept in the project's design records) — with mechanism specification, state field designs, pseudocode, and edge case analysis.
- **Motivation**: Debug log analysis (Partner) of a development session showed management spread across 2 turns with 3 cache invalidation events. Sunset counter never completed — only 1 non-management step elapsed before the agent managed again in the next turn (provoked by prunable-tools list visibility during sunset). The turn-end closure directly addresses this: management phase closes when the agent's turn ends, preventing the next turn from seeing the tools list.
- **Path A (above threshold) unchanged**: When utilization remains above the management-phase threshold, the turn-end signal is consumed without acting. Threshold is authoritative — the agent SHOULD keep managing if utilization is still high.
- **Entry path defensive clear**: When entering management phase (not previously active), any stale `turnBoundaryExit` signal is cleared. Prevents a scenario where the signal was set but the phase exited through another path before it could be consumed.
- **Audit**: Principal-Partner (Opus) — PASS, all proposal elements faithfully implemented. Associate-Codex — PASS with one Important finding: sunset counter reset used `lastStepHadManagementTool` (presence-only) instead of `lastManagementSucceeded` (success-filtered). Fixed in commit `bb9d6cb`.

---

## [Session 41] - 2026-02-27 — Phantom context_info Tool Part Fix

### Fixed
- **Phantom `context_info` tool parts during dormant phase**: `insertMessageIdContext()` in `message-ids.ts` created synthetic `context_info` tool_use/tool_result pairs on text-only assistant messages as a carrier for `<icm-id>` tags. These appeared during dormant phase (when actual context injection is correctly gated off), causing test agents to believe `context_info` was "intermittently available" and attempt to call it as a real tool. Fix: text-only assistant messages now receive text parts instead of synthetic tool parts for `<icm-id>` tags. The Session 30 tool_use/tool_result pairing concern only applies to messages WITH existing tool_use blocks — text-only messages have no pairing to disrupt. (`lib/message-ids.ts`)

- **Append-fail fallback guard tightened**: When `appendMessageIdTagToToolOutput()` fails on an existing tool part (non-string output, non-completed status), the code previously fell through to the text-part fallback — potentially adding a text part alongside tool_use blocks. Now explicitly gates: if a tool part exists, append-or-skip (never fall through to text injection). Ensures the Session 30 safety boundary is structurally enforced, not implicitly relied upon. (`lib/message-ids.ts`)

### Removed
- Unused imports from `message-ids.ts`: `createSyntheticToolPart`, `getLastUserMessage`, `UserMessage` type, and `toolModelId` computation — all only served the old synthetic tool part fallback.

### Design Notes
- **Root cause analysis**: Debug log from context-loading test session showed agent calling `context_info` during dormant with intermittent "unavailable tool" errors. Investigation revealed two separate systems using the same `tool: "context_info"` synthetic part: (1) context injection (`inject.ts`) — correctly gated on activation + thresholds, (2) message-ID tagging (`message-ids.ts`) — always-on for compress boundaries. The tagging system's fallback was creating phantom tool parts that the model conflated with the injection system.
- **DCP v1.2.7 had explicit warning** ("context_info tool is only available to the environment — do not attempt to call it") which ICM's redesigned prompts removed. The phantom tool parts made this worse — models saw `context_info` in their context and tried to replicate the pattern.
- **Audited by Associate-Codex and Associate-Gemini**: Both PASS. Codex identified the append-fail guard improvement. Gemini confirmed pipeline ordering (`insertPruneToolContext` before `insertMessageIdContext`) means context injection tool parts are always available for tag appending during management phase — no coexistence issue.

---

## [Session 40] - 2026-02-27 — Token Estimation Accuracy Improvements

### Fixed
- **Compress estimation misses reasoning/thinking parts (~17K impact)**: `compress.ts` content collection only checked `type === "text"`, missing `type === "reasoning"` parts entirely. When assistant messages with thinking blocks were compressed, the thinking tokens were freed but not counted in the savings estimate. Fix: collect both `"text"` and `"reasoning"` part types. (`lib/tools/compress.ts`)

- **Tool input args not counted for most tools (~2-4K impact)**: `extractToolContent` in `strategies/utils.ts` only extracted input for `question`, `edit`, and `write` tools. All other tools (mcp_task, mcp_bash, mcp_read, etc.) had their inputs ignored. Fix: extract `part.state.input` for ALL tools uniformly. (`lib/strategies/utils.ts`)

- **Compress summary replacement tokens not accounted for**: Compress writeback formula was `lastTokens - estimatedRemovedTokens`, but the summary that replaces compressed messages adds tokens back. Fix: `lastTokens - estimatedRemovedTokens + summaryTokens`. Partially masked other estimation errors by making estimates appear closer to actual than they were. (`lib/tools/compress.ts`)

### Added
- **Structural overhead constants in token estimation (~4-5K impact)**: API token counts include message wrappers, tool_use/tool_result JSON structures, base64 IDs, and content block markers not present in text content. Added empirically-derived constants: MSG_OVERHEAD=15 (per message), TOOL_OVERHEAD=65 (per tool cycle), THINKING_OVERHEAD=12 (per thinking block). Applied in both compress estimation and `calculateTokensSaved`. (`lib/tools/compress.ts`, `lib/strategies/utils.ts`)

### Design Notes
- **Three-system analysis**: Investigated token counting across Anthropic API, OpenCode, and ICM. Key discoveries: (1) `tokens.reasoning=0` for Opus 4.6 — thinking tokens counted in input/cache, not reasoning field; (2) TUI and ICM formulas are identical; (3) thinking blocks persist in conversation and are marked non-cacheable; (4) stable cache prefix = 34,413 tokens across all logs.
- **Cumulative impact**: All gaps underestimate savings (overestimate remaining tokens). Combined ~31K token improvement expected. Observed discrepancy was ICM=124K vs TUI=83.5K (40K gap); remaining ~9K gap is from text/reasoning of fully-removed messages (P2, deferred — requires restructuring prune flow).

---

## [Session 39] - 2026-02-26 — Context-Info Turn-Lag Fix + Token Scan + Persistence Re-Arming

### Fixed
- **Context-info turn-lag after management operations**: After ICM management tools (prune, distill, compress) executed, `updateContextUsage()` overwrote tool writeback estimates with stale API tokens from the step that called the tool. This caused context_info to show pre-management utilization for one step, leading agents to distrust post-op feedback and over-manage. Fix: writeback guard — when `lastStepHadManagementTool=true` AND state has writeback values, skip API token overwrite and run all threshold logic with estimated values. Self-corrects on next step when fresh API data arrives. (`lib/hooks.ts`)

- **Token scan condition fails with efficient prompt caching (latent bug, exposed by Session 38 cooldown)**: `updateContextUsage()` scanned backward for the last assistant message with `tokens.input > 0`. Anthropic's `tokens.input` excludes cached tokens — when caching is efficient (all input served from cache), `input = 0`. The scan skipped recent assistants and found older pre-management messages with stale token data (~93% thresholdPct), causing: (1) `stepsSinceManagement` reset to 0 every affected step, preventing sunset countdown from ever reaching 6; (2) management phase re-arming after cooldown cleared it. Fix: changed scan condition to `tokens.output > 0` — output is always >0 (model always generates output tokens). Matches `getCurrentTokenUsage` in strategies/utils.ts which already used `output > 0`. (`lib/hooks.ts`)

- **Management-phase re-arming via persistence (exposed by Session 38 cooldown)**: `managementPhaseActive` was restored from persisted state on session re-initialization, but its companion fields (`stepsSinceManagement`, `cooldownPending`, `lastStepHadManagementTool`) were NOT persisted. When cooldown cleared the flag in memory, session re-initialization (triggered by subagent task switching) loaded the stale `true` from disk, re-arming the management phase at any thresholdPct — regardless of the 90% entry condition. Fix: removed `managementPhaseActive` from persistence restoration. The phase re-enters naturally via `updateContextUsage()` when thresholdPct genuinely reaches 90%. Root cause identified by unanimous consensus of Associate-Opus, Associate-Gemini, and Associate-Codex. (`lib/state/state.ts`)

### Added
- **Post-management acknowledgment signal**: When context_info displays writeback estimates (post-management step), values are prefixed with `~` and compaction suffix includes ", post-management estimate". Example: `[context: ~115K/200K tokens (~57%) | ~43K before compaction, post-management estimate]`. Distinguishes estimated from authoritative data so agents can calibrate trust. (`lib/messages/inject.ts`)

- **Standardized context loading test** (`testing/ctx-load/`): 6-phase lifecycle test protocol with 7 calibrated filler files (~130K tokens). Exercises full lifecycle: dormant → advisory → management-phase → active management (distill → prune → compress) → sunset → cooldown → dormant. Includes observation templates and pass/fail criteria. (`testing/ctx-load/test-prompt.md`)

### Design Notes
- **Full lifecycle test PASSED**: All three Session 39 fixes verified in isolated test. Dormant silence below threshold, correct management-phase activation at ~90% thresholdPct, post-management estimates with `~` prefix, and clean dormant return after 8 sunset turns with zero injections.
- **Dual-denominator system confirmed working**: `displayPct` uses contextLimit/200K (matches TUI, shown to model), `thresholdPct` uses usableCapacity/168K (internal threshold comparisons), "before compaction" uses usableCapacity. Both signals present — agents get TUI-aligned percentage AND real operational headroom.
- **Cooldown utilization already works by construction**: `buildContextStatus()` pushes to contentParts before the cooldown branch in `insertPruneToolContext()`. No code change needed — agents see utilization data alongside cooldown message.
- **Automatic strategies don't need turn-lag compensation**: Typical savings 0-5K tokens/step (<2.5%), no conflicting signals, no writeback.
- **Investigation**: Debug analysis by Principal-Partner (code) and Associate-Gemini (log files) identified the token scan bug from 41 context snapshots showing 13 assistant steps without management tools — well past the 6-turn sunset.

---

## [Session 38] - 2026-02-26 — Management Phase Action-Coupled Hysteresis + Sunset Countdown

### Changed
- **Management phase uses sticky entry with action-coupled hysteresis**: `managementPhaseActive` no longer continuously recalculated every step. Now enters only when utilization crosses UP through the management-phase threshold (90%). Below threshold, phase stays active as long as the agent's last step included a management tool (prune, distill, or compress). Eliminates the previous behavior where a single successful prune dropping utilization below 90% immediately killed all management injection in performance-plus-cache mode (advisory=0). (`lib/hooks.ts`)

- **Sunset countdown replaces per-operation cooldown**: When the agent stops using management tools below threshold, a 6-step sunset countdown begins. During sunset, the prunable-tools list remains visible (agent can resume management). When the countdown expires, cooldown fires as a one-shot transition signal ("Return to your primary work"), then management phase exits to dormant. Counter resets to 0 if the agent resumes management during sunset. (`lib/hooks.ts`, `lib/messages/inject.ts`)

- **Hard floor (40%) for over-management protection**: If utilization drops below 40% during management phase, cooldown fires immediately regardless of agent behavior. Prevents infinite management cycles. (`lib/hooks.ts`)

- **Cooldown gate replaced**: Old `lastToolPrune && lastManagementSucceeded` gate in inject.ts replaced with `cooldownPending` flag. Cooldown now fires from the sunset/floor logic in hooks.ts, not from per-tool success tracking. Eliminates the `lastManagementSucceeded` gap where compress.ts never set the flag (latent bug where cooldown could fire on stale state from prior prune/distill). (`lib/messages/inject.ts`)

### Added
- **New state fields**: `lastStepHadManagementTool` (per-step detection — true if most recent assistant message contains a management tool part), `stepsSinceManagement` (sunset counter — increments when below threshold and no management tool on last step), `cooldownPending` (one-shot flag consumed by inject.ts to fire cooldown). All transient — not persisted, reset on compaction and session restart. (`lib/state/types.ts`, `lib/state/state.ts`, `lib/state/utils.ts`)

### Fixed
- **Sequential management now works**: prune → distill → compress operations no longer interrupted by cooldown between operations. The action-coupled persistence keeps the management phase active while the agent is actively managing. This was never supported in DCP or ICM — the per-operation cooldown was inherited from DCP v2.0.0 unchanged.

- **`managementPhaseActive` reset on compaction**: Sticky entry requires explicit reset when compaction drops utilization. Without this, management phase would persist after compaction and produce a spurious cooldown message 1-6 steps later. (Identified by Associate-Opus during code review.) (`lib/state/utils.ts`)

### Design Notes
- **Critical timing**: When `cooldownPending` is set in `updateContextUsage()`, `managementPhaseActive` stays true for one more step — allowing the threshold gate in `insertPruneToolContext()` to pass. Cooldown fires in inject.ts, THEN sets `managementPhaseActive = false`. Next step: gate fails → dormant.
- **Per-step detection before consumption**: `lastStepHadManagementTool` is computed from the last assistant message in the hook handler (before `updateContextUsage`), then consumed by `updateContextUsage`. Intentional separation — hook orchestrates the sequence.
- **`lastToolPrune` and `lastManagementSucceeded` preserved as dead code**: Both still set but no longer consumed by any cooldown logic. Cleanup deferred to avoid modifying tool-cache.ts and prune-shared.ts in this change.
- **Hardcoded constants**: `managementWindowTurns = 6` and `overManagementFloor = 40` are SPEC v2.2 values, to be made configurable in a future session.
- **Validation**: Associate-Opus (architectural correctness + design goal alignment) and Associate-Codex (implementation fidelity + bug hunting) independently reviewed. Both PASS. Opus identified the compaction reset gap (fixed). Codex verified all 13 checklist items with line citations.

---

## [Session 35] - 2026-02-25 — Dense Sequential Prunable-Tools IDs + Cooldown Fix

### Changed
- **Dense sequential numbering for prunable-tools list**: Replaced scattered positional IDs (e.g., 46, 57, 58, 59, 60, 61) with dense 1-indexed sequential IDs (1, 2, 3, 4, 5, 6). Models were hallucinating IDs in the sparse gaps between prunable positions — with 11 protected tool types, only a few of 85+ positions were actually prunable. New `prunableIdMap` on state bridges the display layer (`buildPrunableToolsList` in inject.ts) and validation layer (`executePruneOperation` in prune-shared.ts). Map is rebuilt fresh each time the prunable-tools list is generated; during cooldown (when the list isn't shown), the map is intentionally not rebuilt. `toolIdList` and all strategies remain unchanged. (`lib/messages/inject.ts`, `lib/tools/prune-shared.ts`, `lib/state/types.ts`, `lib/state/state.ts`, `lib/state/utils.ts`)

### Fixed
- **Cooldown no longer fires after failed management operations**: Previously, `lastToolPrune` triggered cooldown after ANY management tool execution, including failures where all IDs were rejected. This created a failure cascade: model fails → prunable-tools list hidden by cooldown → model retries blind → fails again. New `lastManagementSucceeded` flag is set `false` at `executePruneOperation` entry and `true` only after at least one ID validates successfully. Cooldown condition now requires both `lastToolPrune && lastManagementSucceeded`. Failed operations leave the prunable-tools list visible for retry. (`lib/messages/inject.ts`, `lib/tools/prune-shared.ts`, `lib/state/types.ts`, `lib/state/state.ts`, `lib/state/utils.ts`)

### Design Notes
- **Dense IDs are display-only**: Internal systems (strategies, tool cache, prune sets) continue using callIDs. The dense numbering exists solely between display generation and tool validation — a mapping layer, not an architectural change.
- **Cooldown fix covers prune and distill** (both use `executePruneOperation`). Compress has a separate code path — if compress failures also need cooldown bypass, that would be a follow-on task.
- **Validation**: Associate-Codex and Associate-Opus independently reviewed all 5 modified files against the handoff specification. Codex flagged that `prunableIdMap` isn't rebuilt during cooldown; Opus classified this as correct (pre-existing behavior, map has no consumer during cooldown). User confirmed: cooldown signals management phase is over — rebuilding the map during cooldown is unnecessary computation.

---

## [Session 33] - 2026-02-24 — Critical Bug Fix: rejectsTextParts Injection Gate

### Fixed
- **Removed `rejectsTextParts()` gate from inject.ts — root cause of Session 30 crash bug**: The `rejectsTextParts(modelID)` branching (adopted from DCP dev-latest, an unreleased version) checked `userInfo.model?.modelID` to determine whether to inject tool parts (Claude) or text parts (non-Claude) into assistant messages. On OpenCode 1.1.58, `model.modelID` is not populated on user messages — it evaluates to empty string. `rejectsTextParts("")` returns `false` for ALL models, including Claude. ICM therefore injected text parts into assistant messages containing real tool calls, creating `[..., tool_use, text]` structures that break Anthropic API validation (`tool_use ids without tool_result blocks`). Fix: unconditionally create tool parts for assistant messages, matching DCP v2.0.0 and v2.1.7's proven approach. `modelID` still passed to `createSyntheticToolPart` for Gemini metadata detection. (`lib/messages/inject.ts`)

### Design Notes
- **DCP v2.0.0 and v2.1.7 (both released versions) unconditionally create tool parts for assistant messages.** Only DCP dev-latest (unreleased, targeting OpenCode 1.2.x) uses `rejectsTextParts`. The feature was prematurely adopted during Session 30's DCP cherry-pick implementation.
- **`rejectsTextParts()` retained in utils.ts** for potential future use when OpenCode populates `model.modelID`.
- **Investigation report**: `testing/bug-hunt/2026-02-24/REPORT-session33-bug-root-cause-and-fix.md`

---

## [Session 30] - 2026-02-24 — DCP Cherry-Pick ADOPT Items + Prune Origins

### Added
- **Prune origins tracking (Path A)**: Every prune operation now records which user message triggered it (`PruneOrigin` type with `source` and `originMessageId`). Origins tracked across all prune paths: automatic strategies (deduplication, supersede-writes, purge-errors), agent-directed tools (prune, distill), and sweep command. Foundation for undo reconciliation — when a trigger message is removed (/undo), the prune can be reversed. New types: `PruneOriginSource`, `PruneOrigin`. (`lib/state/types.ts`, `lib/state/state.ts`, `lib/state/persistence.ts`, `lib/state/utils.ts`, `lib/strategies/deduplication.ts`, `lib/strategies/supersede-writes.ts`, `lib/strategies/purge-errors.ts`, `lib/tools/prune-shared.ts`, `lib/commands/sweep.ts`)
- **Origin sync and undo reconciliation**: New `syncToolOrigins()` function runs every transform hook call. Removes orphaned origins (tool no longer in prune set) and reconciles undo operations (origin message removed from conversation → reverses the prune). (`lib/messages/sync.ts` — new file, `lib/hooks.ts`)
- **~~`rejectsTextParts()` for model-aware synthetic part injection~~** *(REVERTED in Session 33 — caused crash bug, see above)*: Function created in `utils.ts` but gate removed from `inject.ts`. Assistant messages now unconditionally receive tool parts.

### Changed
- **Deterministic SHA-256 IDs for all synthetic parts** (HIGH VALUE): Replaced non-deterministic `ulid()` with SHA-256 hash seeded from stable message IDs. When synthetic parts have identical IDs between turns, Anthropic's prompt cache prefix is preserved at injection points. Compress summary messages use `anchorMessageId` as seed (content is stable across turns — maximum cache benefit). Context injection uses last-message ID as seed (stable within each step). ICM prefix: `msg_icm_summary`, `prt_icm_text`, `prt_icm_tool`, `call_icm_tool`. (`lib/messages/utils.ts`, `lib/messages/prune.ts`)
- **`syncToolCache` made synchronous**: Function never performed async operations — `async` keyword and `Promise<void>` return type removed. `await` removed from call site in `prune-shared.ts`. (`lib/state/tool-cache.ts`, `lib/tools/prune-shared.ts`)
- **`validateConfigTypes` exported**: Now accessible for external validation. (`lib/config.ts`)

### Fixed
- **Non-null assertion safety**: Replaced unsafe `map.get(key)!.push(...)` with safe `const arr = map.get(key); if (arr) arr.push(...)` pattern in deduplication and supersede-writes strategies. Pure defensive coding. (`lib/strategies/deduplication.ts`, `lib/strategies/supersede-writes.ts`)
- **Malformed compress summaries guard**: `filterCompressedRanges()` now checks `typeof summary.summary === "string" && summary.summary.length > 0` before processing. Guards against corrupted persisted state. (`lib/messages/prune.ts`)
- **Config validation clamping ≥ 1**: `nudgeFrequency`, `turnProtection.turns`, and `purgeErrors.turns` are clamped to minimum of 1 after config merge. Prevents division-by-zero or infinite loops from zero values. (`lib/config.ts`)
- **State persistence after compaction reset**: `saveSessionState()` now called immediately after `resetOnCompaction()`. Prevents stale pre-compaction state from being loaded if session restarts after compaction. (`lib/state/state.ts`)

### Design Notes
- **Origins are Path A (origins only, keep Set-based state)**: Per Session 29 user decision. Origins are a Map alongside the existing Set-based toolIds/messageIds — no Set→Map migration. Set→Map migration deferred to combine with turn-lag accuracy improvements in a future session.
- **Deterministic IDs are the prerequisite for ID-based compress**: The always-on ID tagging system (deferred to dedicated session) depends on stable IDs to maintain cache coherence. This change establishes the foundation.
- **1.4 (Prune Compress Tool Content) verified already handled**: ICM's `pruneToolOutputs` replaces compress tool output content (not full part removal). `pruneFullTool` only removes edit/write parts. No change needed.

---

## [Session 25] - 2026-02-15 — Turn-Lag Compensation for ICM Tool Operations

### Fixed
- **Post-operation context estimates now written back to state**: ICM tools (distill, prune, compress) already computed estimated post-operation utilization percentages and included them in tool return strings, but never wrote them back to `state.contextAwareness.lastTokenCount` / `lastUsagePct`. This caused the next step's `[context: N%]` injection and all threshold logic (managementPhaseActive, criticalActive) to use stale pre-management values. Observed discrepancy: TUI showed 41% while agent saw 67% — a 26-point gap compounding across multiple management operations. Fix: 2 lines added in `prune-shared.ts` and 2 lines in `compress.ts` to write the estimated token count and percentage back to state after each operation. Authoritative API-reported tokens overwrite on the next step via `updateContextUsage()`, self-correcting any estimation drift. (`lib/tools/prune-shared.ts`, `lib/tools/compress.ts`)

### Design Notes
- **Revisits prior decision (2026-02-03)**: Original decision "accept 1-turn lag with prompt mitigation, not code estimation" was made before Session 18/19 management evaluations showed agents making emergency-evacuation decisions based on stale percentages. The tools already computed estimates — the missing piece was a 4-line writeback. Estimation error from `estimateTokensBatch()` is small and directional (~±5%), while the error from NOT writing back was catastrophic (26+ points in observed case).

---

## [Session 22] - 2026-02-13 — Compress Protected-Tools Fix + Phase Boundary Design v2

### Added
- **`tools.compress.protectedTools` config option**: New config option (default: `["task"]`) controls which tool types are preserved when inside a compress range. Separate from the global `tools.settings.protectedTools` which guards distill/prune/sweep. Set to `[]` to revert to upstream DCP compress behavior (compress everything in range). This deviates from Dan's (tarquinen's) original compress design — if it causes agents to fail compress operations, it can be disabled instantly via config without code changes. (`config.ts`, `compress.ts`, `icm.schema.json`)

### Changed
- **Compress tool filters protected tools from range operations**: `collectToolIdsInRange` previously captured all tool callIDs indiscriminately — tools listed in `tools.compress.protectedTools` (default: just `task`) within a compress range are now preserved. Messages containing protected tool parts are kept intact. Result message reports preserved count. (`compress.ts`)
- **Deduplication and purge-errors strategies fall back to global `protectedTools`**: Both strategies had independent `protectedTools` lists (default: empty) with no fallback to the global `config.tools.settings.protectedTools`. Now check both lists. Defense in depth — practical risk was low (task calls rarely duplicate, task errors are rare) but the architectural gap should be closed. (`deduplication.ts`, `purge-errors.ts`)

### Patched from DCP upstream (v2.0.1→v2.1.3)
- **Compress boundary search now uses transformed message view** (Fix 1): `structuredClone(messages)` + `applyPruneTransforms()` creates the view agents actually see, then searches that. Results mapped back to raw message indices. Fixes boundary mismatches where agents reference text from pruned/compressed content. (`compress.ts`, `utils.ts`)
- **Fuzzy matching fallback for compress boundaries** (Fix 2): Exact match first, then `fuzzball` `partial_ratio` (minScore 85, minGap 15). Reduces compress failures from imprecise boundary strings. New dependency: `fuzzball ^2.2.3`. (`utils.ts`, `package.json`)
- **Ignore skipped/ignored user content in boundary search** (Fix 5): `findStringInMessages` skips messages where `isIgnoredUserMessage()` is true and parts where `part.ignored` is true. Prevents phantom boundary matches against invisible content. (`utils.ts`)
- **Filter already-pruned IDs from compress token counting** (Fix 8): `prunableIds.filter(id => !state.prune.toolIds.has(id))` before token estimation. Fixes double-counting tokens for content pruned by previous operations. Improves post-op feedback accuracy. (`compress.ts`)
- **Store compress summary prefix at creation time** (Fix 3): `[Compressed conversation block]\n\n` prepended when storing summary, not when displaying. Ensures searchable consistency between stored and displayed content. (`compress.ts`, `prune.ts`)

### Design Notes
- **Compress protection is EXPERIMENTAL — deviates from upstream DCP**: Dan (tarquinen, DCP maintainer) confirmed compress is designed to replace entire message ranges. He noted "it can't keep specific tool parts that no longer have a parent message." ICM's fix preserves entire messages containing protected tool parts — a blunt instrument. The config option exists specifically so this can be toggled off if it causes compress to fail or underperform. Open questions: (1) Message granularity for mixed protected+unprotected content. (2) Compress summary doesn't account for still-present protected content. (3) Interaction with v2 adaptive feedback architecture not yet evaluated.

---

## [Session 19] - 2026-02-11 — Compress Guardrails + Dual-Metric Context Signals

### Added
- **3-tier threshold architecture**: activation 88% / management-phase 92% / near-limit 94%. Management-phase is primary cyclic-mode trigger with calm framing; near-limit is failsafe that should rarely fire.
- **Post-operation utilization feedback**: Tool results for prune/distill/compress now include `~N% was ~M%` showing utilization change. Highest-impact refinement — agent now knows when to stop.
- **Dual-metric context signals**: All injection strings include `~NK before compaction` (absolute remaining usable tokens) alongside TUI-aligned percentage. Different units prevent metric confusion.
- **Distill-first prerequisite gate** in compress.md: "Have individual tool outputs been managed first?" Addresses both observed failures (Session 18: agent compressed own distillations; Session 19: agent skipped distill entirely).
- **Tool conservation hierarchy** in system.md: `distill > compress > prune` as procedural instruction, not just guidance.
- **Compression scope guidance** in compress.md: "Prefer specific concluded topics over broad ranges." Addresses agent compressing range containing its own distillations.
- **Near-limit notice** clarified as "near usable context limit" to prevent confusion when TUI% shows apparent headroom.
- **Risk 4** in design.md: Compress overuse pattern risk with structural guardrails mitigation.
- **Open Questions Q6/Q7** in design.md: Runtime validation needed for compress guardrails and `before compaction` annotation effectiveness.

### Changed
- **Compress-nudge rewritten tool-neutral**: Was the only tool with a dedicated nudge — architecturally biased toward compress at pressure moments. Now names both distill and compress with scope-matching guidance.
- **Distill elevated to "primary instrument"** (not "favored"): Operational/descriptive framing vs aspirational. Applied in distill.md and system.md tool list.
- **Language deescalation across all prompts**: "active workspace" replacing "working mind" (identity metaphor converted capacity warnings to cognitive death threat); critical notice rewritten with choice framing ("Otherwise, continue with your task" making inaction valid); management-phase calm trigger.
- **Advisory disabled (0%) in performance-plus-cache mode**: Advisory prematurely triggered management behavior in cyclic mode. Management-phase at 92% is the intentional trigger.
- **Threshold spacing revised**: 88/0/92/94 for perf+cache, 85/90/92/94 for max-task. 2-point spacing provides distinct tiers.
- **Mode descriptions** now define signal patterns for agent recognition (temporal sequence of signals).

### Fixed
- **Advisory remaining capacity bug**: Was reporting remaining against `contextLimit` (total window), not `usableCapacity`. Same false-headroom problem. Fixed to use `usableCapacity`.
- **False-headroom problem**: Agent saw TUI 79% and thought it had 20% headroom when actually 5% from compaction. Four Associates independently concluded two same-unit percentages is an inherent confusion trap. Solved with absolute remaining tokens (different unit).

## [Session 18] - 2026-02-10/11 — Management Cycle Evaluation

### Added
- **ICM management cycle evaluation report**: First live management cycle analyzed by 4 agents. 480-line report with per-operation assessment, information loss catalog, pressure analysis, prompt language evaluation.
- **Confabulation finding**: Agent used ICM tools at 43% utilization when ICM was dormant. Inverse prompt permeability — analytical knowledge of injection code bled into operational behavior. Caused ~50K token cache shift.
- **step-finish data** confirmed as authoritative for cache analysis (per-API-call); ICM debug logs are supplementary (per-turn, conflate agentic loop).
- **DCP analysis scripts** made portable: `--storage` flag + `OPENCODE_STORAGE` env var + UTF-8 encoding.

### Changed
- **Management cycle grade: C-** (rushed/counter-productive). 6 operations in ~105s reduced context from ~82% to ~24%. Pressure-driven evacuation, not circumspect curation.
- **Root causes identified**: Social pressure, "working mind" identity metaphor, catastrophe framing in critical notice, no assessment gates, no post-op feedback, cumulative injection stacking.

## [Sessions 15-17] - 2026-02-09/10 — Modes of Management Prompt Refinement + ICM Fork

### Added
- **Modes of Management prompt content** (Task Group 7): Drafted through 3-Associate iterative refinement (Opus, Gemini, ChatGPT — two rounds each with persistent sessions). Key language: "accumulation is by design" (ChatGPT), "environment tracks capacity" (Gemini), "refine your context for the work ahead" (Opus). Active mode uses "relational structure" (ChatGPT) over "relational value."
- **ICM README v1.0.0**: 397-line comprehensive README. Two-phase: Partner draft from codebase/specs, then ChatGPT + Gemini parallel review catching 7 corrections.
- **ICM forked as independent project**: `intelligent-context-management-v1.0.0/` — DCP modifications evolved into fundamentally different philosophy and architecture.
- **Project renamed**: `context-pruning` → `context-management`.
- **Package identity resolved**: `@defendthedisabled/intelligent-context-management`.

### Changed
- **Multi-model refinement insight**: Modes section's unique contribution is narrow — adds scheduling semantics for when management becomes appropriate. How/why/what already established in existing prompt sections.

## [Sessions 12-14] - 2026-02-08/09 — OpenSpec Proposal + Audits + Implementation

### Added
- **OpenSpec proposal** `add-intelligent-context-management`: proposal.md, design.md (v2), tasks.md, 9 delta specs. 48 implementation subtasks across 10 task groups.
- **ICM code implementation** (Groups 1-6, 8-9): 8 files modified across types, state, config, hooks, inject, persistence, utils, prompts. 41 subtasks complete. Partner audit found 3 issues — all fixed.
- **ICM economic analysis**: Carrying cost discovery (API cache.read at 0.1P offsets invalidation savings). ICM advantage is quality-driven on API, cost-driven on MAX.

### Changed
- **Mode rename**: `performance-plus-cache`, `max-task-performance`, `max-coding-performance` (user's original naming restored).
- **Cache impact**: "minimal" not "zero" for cloned message injection.
- **Advisory-blocking fix**: Modes set default thresholds, not architectural gates. `insertPruneToolContext` gates on ANY configured threshold being met. User config always respected.
- **Economic claims corrected**: Raw invalidation — compaction cheaper (~67K vs ~107K MAX). ICM wins only with recovery tax (~107K vs ~140K).
- **Nudge fires at advisory** in max-task-performance mode. nudgeFrequency default 30 (not 20).

### Fixed
- **Audit corrections** (3 rounds: Partner + ChatGPT/Opus + Partner): 15 contradictions from incomplete propagation of static-from-turn-1 decision. tasks.md test cases, design.md goals, economic claims, nudge pseudocode, timeline conflicts.
- **Consolidation** (per Fresh audit): 1599→1527 lines (-4.5%). §11.2 bloat trimmed, redundant Note/Key blocks removed, cross-references added.

## [Sessions 9-11] - 2026-02-07/08 — DCP→ICM Architecture + Core Exploration

### Added
- **ICM Architecture Design v2**: 1264-line document, 14 sections with implementation pseudocode for all key components.
- **Modes of Management architecture**: `performance-plus-cache` (default, cyclic) and `max-task-performance` (active). Mode determines injection gating behavior.
- **Three OpenCode core investigations**: (1) SessionCompaction.prune() — cache-destructive, value-blind, coding-biased; (2) Dynamic tool loading — eliminated, cache tier 1 invalidation; (3) System prompt injection — Option A (permanent after activation) confirmed optimal.
- **Compress prompt first-principles redesign**: 4 agents + web research. Process→product cognitive model, schema-aligned boundary terminology ("boundaries" not "anchors"), inception-risk avoidance.

### Changed
- **Static cached prefix decision**: Both tool definitions (~2K tokens) and system prompt (~600-800 tokens) static from turn 1. Zero system-tier cache invalidation for ICM's entire lifetime.
- **Threshold defaults**: activation 88%, advisory 92%, critical 96% (subsequently revised in Session 19).
- **Performance cap**: 185K tokens (175K too low for GPT 5.2's 272K context).
- **Plugin-first confirmed**: No OpenCode core modifications needed. prune() disableable via config, system prompt via hooks, tools static.

## [Sessions 5-8] - 2026-02-01/05 — Context Awareness + Cache Economics + v2.0.0 Rebase

### Added
- **Context awareness implementation**: Hybrid injection — ambient `[context: N%]` every turn, advisory at 85%/90%. Dynamic model-aware thresholds replicating OpenCode core `isOverflow()` formula.
- **Cache invalidation impact analysis**: 27% of DCP pruning operations trigger cache invalidation. Potential 67% cost reduction by deferring management.
- **Dual-denominator system**: `usableCapacity` for threshold computation, `contextLimit` for reporting. Models with different thinking budgets get stable threshold semantics.
- **Three-tier configurable thresholds**: nudge/advisory/critical, all user-configurable.
- **Performance cap design**: Absolute token guard (185K default) for large-context models.
- **v2.0.0 rebase**: Part-based injection, structured tool schemas, permission system. 13 files, 440 insertions, 142 deletions.

### Changed
- **Context reporting denominator**: Switched from `usableCapacity` to `contextLimit` (matches TUI). Eliminated conversion instruction that triggered Sonnet hallucinations.
- **System prompt rewritten**: XML→markdown, removed TUI conversion, removed "background cognitive work" framing. ~45% shorter (~550 token savings).
- **1-turn lag**: Accepted with prompt mitigation, not code estimation. Architecturally inherent.

### Fixed
- **Context utilization accuracy bug**: Both DCP-ACF and OpenCode core excluded `cache.write` from token count. Total input = input + cache.read + cache.write (disjoint partitions). PR submitted upstream.
- **Hallucination pathway confirmed**: Sonnet confabulated `<system_warning>` tag from XML patterns + TUI conversion instruction + dual-system framing. All triggers removed.

### Removed
- **Workflow modes system**: Silently overrode user config, untested presets with unvalidated labels. nudgeFrequency and turnProtection now read directly from user config.

## [Sessions 1-4] - 2026-01-28/31 — DCP Evaluation + ACF Optimization + Compress Integration

### Added
- **DCP codebase analysis**: Identified key gaps — structural criteria only, context-as-debt framing, no task-type differentiation, count-based nudging, coding-workflow assumptions.
- **ACF optimization design**: Three-tier optimization (reframing, guidance, mode switching). Semantic relevance criteria, task-type awareness, information-value framing.
- **ACF-grounded prompt redesign**: Removed all WILL/MUST triggers, unified criteria, judgment-based. Cognitive architecture framing (network effect, dynamic focus, discovery engine).
- **Compress tool adopted from DCP dev branch**: Domain-neutral code, useful synthesis capability. Prompt rewritten ground-up from ACF first principles.
- **Conditional prompt rendering**: Consolidated prompt files into unified templates with `<discard>/<extract>/<compress>` XML tags.
- **Agnostic usage examples** established as design principle: structure-showing examples with generic placeholders; directed examples reserved for demonstrating reasoning.

### Changed
- **DCP-ACF shifted from rule-based to judgment-based** context management. Mandatory triggers are anti-autonomy per ACF §1.1.
- **Context window framed as cognitive architecture**, not capacity. Structural, interrelated understanding vs quantitative container.

### Fixed
- **Discard reason validation**: Prompts instructed model to use superseded/integrated/obsolete but code only validated completion/noise — caused infinite error loop.
- **Compress 3-arg error**: 100% failure rate across all debug logs. Agent omitted `topic` parameter. Fixed with concrete examples and `## How It Works` parameter list.
- **Extract invalid IDs on protected tools**: Differentiated error messages explaining WHY an ID was rejected.
