# Modes, thresholds and phases

How ICM decides when the agent manages its context. The [README](../README.md) explains why it
works this way; [configuration.md](configuration.md) covers where these settings live.

## Modes

A mode decides when ICM opens a management phase. It does not change the tools or what they do, and
capacity management and overflow protection work the same way in every mode.

With no mode set, ICM makes its *built-in choice* for each request: `compact` for the models it
recognizes as served on routes whose provider documents dropping reasoning after an edit to earlier
conversation, and `optimize` or `cyclic` for every other model by its context window (see *Choosing
a mode*, below). A mode other than `auto` that wins for a request turns that choice off for it:

```jsonc
// icm.jsonc: optimize for every model without a modelModes rule or an agent mode of its own,
// Claude 5.1+ and GPT-6.2+ included. Leave "mode" unset to keep the built-in choice; "auto" keeps
// it too.
{ "contextAwareness": { "mode": "optimize" } }
```

| Mode | When management opens | Assessment checkpoints |
|---|---|---|
| `cyclic` | When context reaches the management-phase threshold (90% of usable capacity by default), and by the limited manual entry described below. It has no scheduled checkpoints by default: the agent manages in one phase and returns to work. The built-in choice for models it does not give `compact` whose context window is under `modeAutoThreshold` or not known. | Off (`accumulationInterval.cyclic: 0`) |
| `optimize` | At the agent's own choice after an assessment checkpoint, by the limited manual entry described below, and at the management-phase threshold. When it manages, it prepares its whole working model and applies one staged queue. The built-in choice for models it does not give `compact` whose context window is at least `modeAutoThreshold`. | Every 200,000 tokens of accumulated work (`accumulationInterval.optimize`) |
| `compact` | When the agent enters management, during work or after an assessment checkpoint, and at its own threshold (`compactThreshold`, the management percentage by default). It renews the whole working context in one deliberate pass with the same selective tools. The built-in choice for Claude 5.1+ on `anthropic` and `amazon-bedrock` and GPT-6.2+ on `openai`. Needs stored notice delivery: under request-only delivery a request that would use it runs as `optimize`. | Every 250,000 tokens (`accumulationInterval.compact`); `0` turns checkpoints off but not manual entry |
| `auto` | The built-in choice, as with no mode set: `compact` for the models it gives `compact`; for other models, `optimize` when the model's context window (OpenCode's `limit.context` for that model, not its input window or usable capacity) is at least `modeAutoThreshold` (300,000 tokens), otherwise `cyclic` | As the chosen mode |

In every mode, ICM can open a capacity management phase when its early estimate of the context's
size, made as each request is prepared, reaches the management-phase threshold, or in `compact` its
own threshold (see [Thresholds and phases](#thresholds-and-phases)). This estimate is separate from
the final-request check that overflow protection makes.

A checkpoint is a short assessment inside work, not a management phase: the agent decides whether its
context needs management, and continuing to work is a valid answer. Checkpoints come after a set
amount of *accumulated work*: the positive growth in the context's estimated token count on
qualifying steps since the last checkpoint; decreases do not subtract. An agent can also open
management itself with `icm-cmd init-management`. In compact it can do so at any time during work.
Outside compact it gets one manual opening after ICM activates; a new checkpoint, capacity phase or
overflow phase renews it. When entry is unavailable, the command reports why and, when known, the
distance to the next checkpoint. Entering a capacity or overflow phase can also reset the work
accumulated toward the next checkpoint.

**Choosing a mode.** Which mode to use depends largely on the model and how its provider serves it.
The [README](../README.md#work-then-manage-then-work) states what each mode is designed for, and its
[What it costs](../README.md#what-it-costs) explains the constraint `compact` answers,
*prefix-bound reasoning*: two providers document that earlier reasoning a request carries forward is
tied to the conversation that preceded it, its prefix, so an edit to that conversation can cost the
model the reasoning that follows the edit.

- **Claude.** On Claude routes that enforce Anthropic's
  [prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks),
  a thinking block sent back from an earlier turn is checked against the content that preceded it
  when it was produced, so an edit to that earlier content invalidates the thinking blocks after it.
  On the Anthropic Messages and Bedrock Converse protocols, when thinking is on and the model is
  recognized as supporting thinking-block binding (normally Claude 5.1 or later), acf-opencode by
  default, unless overridden, sets the request's `prefix_mismatch_behavior` parameter to
  `"drop_block"`, so a supporting API drops the invalid blocks rather than rejecting the request for
  that mismatch; the model loses that earlier reasoning. On an API that runs the check with the
  parameter unset, a failed check has the behavior Anthropic documents for the model: rejection or,
  for some models, acceptance and billing of the stale blocks.
- **GPT.** OpenAI's [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)
  ("Reasoning item removal across requests") says that on GPT-6.2 and later its API removes an
  eligible reasoning item carried forward in a request when content before it is inserted or edited,
  for example a rewritten earlier tool result; deleting whole items without editing what remains, or
  appending items after the reasoning item, does not by itself trigger that removal reason
  (`prefix_mismatch`), though the guide's other removal reasons still apply. Its
  [Keep the prefix unchanged](https://developers.openai.com/api/docs/guides/keep-prefix-unchanged)
  guide names shortening a tool result and replacing older turns with a summary as such changes. ICM's
  compress summaries, distillations and prune stubs are edits of those kinds. The reasoning guide lists
  earlier turns' reasoning (`reasoning.context: "all_turns"`) for GPT-5.6 models and GPT-6.1 Sol, not
  GPT-6.2, so whether GPT-6.2 keeps reasoning from earlier turns is not documented. What can be lost
  includes current-turn reasoning that the agent used to plan an ICM edit, if it is carried forward
  past the edit. OpenAI documents the rule for its own Responses API. We have not measured how often
  it removes reasoning on the GPT route we use, or what other routes serving these models do.

`compact` aims to change earlier context at fewer points: its scheduled checkpoints come less often by
default, and its Structured Context Renewal prepares the whole working context in one deliberate pass.
It does not limit how often the agent applies edits. If the agent's retained context and syntheses
leave a gap in what the next stage needs from its earlier reasoning, which may not carry through the
edit, it can put that in `execute-management`'s `continuity` argument, which stays with the tool call
as written; this does not restore dropped reasoning. Any applied edit to earlier context can also
break the provider's reuse of cached input, in every mode.

**ICM's built-in choice.** Unless you set a mode, ICM chooses one for each request from the model
serving it:

- `compact` for Claude 5.1 or later on the `anthropic` or `amazon-bedrock` provider, the routes on
  which acf-opencode asks the API to drop invalid thinking blocks, and for GPT-6.2 or later on the
  `openai` provider, the route OpenAI's documentation describes. Provider IDs are compared without
  regard to case. ICM checks the model ID OpenCode sends to the provider when it is supplied, and
  otherwise the configured model ID: an alias such as `opus-5-5` counts when it is sent as
  `claude-opus-5-5`, a namespaced ID such as `us.anthropic.claude-opus-5-5-v1:0` counts, and a supplied
  ID that names no covered model is not rescued by a configured alias that looks like one. Later
  versions are covered without a configuration change.
- for every other model, `optimize` when its context window is at least `modeAutoThreshold` (300,000
  tokens by default), and `cyclic` when it is smaller or not known.

The built-in choice recognizes provider and model IDs; it does not see the protocol, the thinking
setting, acf-opencode's compatibility override or what an endpoint does. So a covered model run with
thinking off still gets `compact`, and other provider IDs are not covered, whatever their endpoint
does. Claude on `google-vertex` is one such case: acf-opencode's Vertex Messages adapter can also ask
the API to drop invalid thinking blocks, but `google-vertex` is not in the built-in choice. The same
holds for `azure`, `openrouter`, `vercel` and a provider ID of your own. GPT-6.1 and earlier, `gpt-oss`
models and the o-series are not covered.

**Which setting wins.** On each request ICM first looks for a mode you set: a `modelModes` rule for
the serving model (a `provider/model` key, then a bare model ID, each matched against the IDs OpenCode
uses for the model, such as an alias like `anthropic/opus-5-5`, not the ID sent to the provider), then
the agent's mode in `agentOverrides`, then a legacy `agentModes` entry, then the global `mode`. If the
first one it finds
is `auto`, or you set none, the built-in choice applies: `compact` for a covered model, otherwise
`optimize` or `cyclic` by context window. Any other mode
it finds applies as set. An unrecognized or legacy global value counts as set and runs as `cyclic`. So:

- a global `"mode"` of `"cyclic"`, `"optimize"` or `"compact"` turns the built-in choice off for every
  model without a rule or agent mode of its own, and copying an example that sets one does the same;
- to keep one model out of `compact`, give it a `modelModes` rule, or give the agent a mode of its own;
- to give `compact` to a route the built-in choice does not cover, give each model ID that route
  serves a `modelModes` rule (see
  [Per-agent and per-model settings](configuration.md#per-agent-and-per-model-settings));
- to let ICM choose wherever no model or agent setting wins, leave the global `mode` unset or set it
  to `auto`: covered models get `compact`, others `optimize` or `cyclic` by context window, and lowering
  `modeAutoThreshold` gives `optimize` to models with smaller windows too;
- an agent's `auto` leaves the choice to ICM, as a global `auto` does, even when a global mode is set.

Under request-only notice delivery `compact` is not available: a request that would otherwise use
`compact`, by your setting or the built-in choice, uses `optimize` instead
([Notices](configuration.md#notices)). Each attempt of a request reselects the mode for its own
serving model, agent and delivery policy, so a retry that acf-opencode sends on another model, or
under another delivery policy, follows that attempt's mode; a retry does not repeat the reply's notice
capture or stored write.

**When a model moves to `compact`.** At the default intervals, `compact` offers assessment
checkpoints after 250,000 tokens of accumulated work, against none in `cyclic` and 200,000 in
`optimize`. It lets the agent open a management phase at any time during work, a phase does not close
after `sunsetSteps`, and it uses an applicable configured `compactThreshold`. It still needs stored
notice delivery. A session that continues under a new mode receives that mode's system prompt at its
next request, a change to earlier context that can invalidate reusable reasoning on a route that
checks its prefix.

As of November 2026 we use `compact` for our prefix-checked Claude routes and plan to move our daily
GPT-6.2 routes to it at a later restart. If Anthropic or OpenAI removes or fixes this behavior, we will
revisit the built-in choice for those models, with the aim of moving them back to `optimize`.

## Thresholds and phases

Percentage thresholds are percentages of **usable capacity** (see
[OpenCode settings](configuration.md#opencode-settings)); compact's own threshold can instead be a
token reserve (`compactThreshold`).

| Setting | What it does | Default |
|---|---|---|
| `contextAwareness.thresholds.managementPhase` | Opens a capacity management phase | `90` |
| `contextAwareness.thresholds.critical` | Shows the near-limit notice | `94` |
| `contextAwareness.thresholds.advisory` | Shows an advisory notice when utilization reaches it, then not again until utilization has fallen back below it; set it under `managementPhase`, or `0` to turn it off | `0` |
| `contextAwareness.accumulationInterval` | Work between assessment checkpoints, per mode | `cyclic: 0`, `optimize: 200000`, `compact: 250000` |
| `contextAwareness.compactThreshold` | Compact's capacity threshold: exactly `{ "percent": N }` or `{ "reserveTokens": N }`; absent, the management percentage | absent |
| `contextAwareness.sunsetSteps` | Steps without management activity before a phase closes by itself (compact has no such sunset) | `6` |
| `contextAwareness.assessmentStepLimit` | Steps an assessment checkpoint may stay open | `6` |
| `contextAwareness.stepProtection` | Steps before a tool output or Task callback can be managed | `4` |

**How a phase closes.** While the effective capacity threshold holds (the management-phase
threshold, or compact's own), any open phase stays open. Below it, a successful execute that leaves
the staged queue empty, or a qualifying turn end, can close it. In compact, executing an empty queue
can close the phase when capacity allows; in the other modes it reports that there is nothing to
execute. Outside compact, a phase also closes after `sunsetSteps` model steps (6 by default) without
management activity, once the phase's entry has been presented to the agent and capacity no longer
holds it. A queue still staged when its phase closes is discarded, not applied.

**Overflow protection** is separate from all of these. After the model request is assembled and
before it is encoded, ICM checks whether it risks exceeding the model's input limit, the hard limit
above which the provider rejects a request; the check keeps a safety margin below that limit. If so,
ICM first tries the agent's staged queue, if it is still usable for the current context; the queue
can include the agent's own syntheses. If more room is needed, it can withhold eligible recent tool
output, within its limits, replacing each withheld output with a short notice that identifies the
tool call or Task callback and says how to get the output back: by re-running a read or search, or
by reading the saved copy from session storage, where the original stays. It ranks outputs by kind
of tool, by how safely they can be recovered, never by their content: first outputs of tools
classified as safe to re-run, such as reads and searches, whose results are expected to repeat while
the underlying files are unchanged; then other tool output, whose re-run may differ or change state;
then results the agent should recover from storage rather than re-run, such as Task callbacks and
file edits. It can withhold output that is
otherwise protected, it does not consult protected-file patterns, and it summarizes none of it.
Ordinary errored tool results are not eligible. When it applies a staged queue or withholds output,
it can open a management phase so the agent can choose its own way forward, and a separate report of
what it did reaches the agent, by default at the next model call. The request can still remain too
large; if ICM still projects an overage, it can warn that the request may fail, and the provider
rejects a request over its limit. `contextAwareness.overflowProtection` configures it.

`icm-cmd context-status` reports the current phase, the context figure and the distance to the next
checkpoint.
