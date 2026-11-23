# Modes, thresholds and phases

How ICM decides when the agent manages its context. The [README](../README.md) explains why it
works this way; [configuration.md](configuration.md) covers where these settings live.

## Modes

A mode decides when ICM opens a management phase. It does not change the tools or what they do, and
capacity management and overflow protection work the same way in every mode.

```jsonc
// icm.jsonc
{ "contextAwareness": { "mode": "optimize" } }
```

| Mode | When management opens | Assessment checkpoints |
|---|---|---|
| `cyclic` (default) | When context reaches the management-phase threshold (90% of usable capacity by default). It has no scheduled checkpoints by default: the agent manages in one phase and returns to work. | Off (`accumulationInterval.cyclic: 0`) |
| `optimize` | At the agent's own choice after an assessment checkpoint, and at the management-phase threshold. When it manages, it prepares its whole working model and applies one staged queue. | Every 150,000 tokens of accumulated work (`accumulationInterval.optimize`) |
| `compact` | When the agent enters management, during work or after an assessment checkpoint, and at its own threshold (`compactThreshold`, the management percentage by default). It renews the whole working context in one deliberate pass with the same selective tools. | Every 250,000 tokens (`accumulationInterval.compact`); `0` turns checkpoints off but not manual entry |
| `auto` | `optimize` for a model whose context window (OpenCode's `limit.context` for that model, not its input window or usable capacity) is at least `modeAutoThreshold` (300,000 tokens), otherwise `cyclic` | As the chosen mode |

In every mode, ICM can open a capacity management phase when its early estimate of the context's
size, made as each request is prepared, reaches the management-phase threshold (see
[Thresholds and phases](#thresholds-and-phases)). This estimate is separate from the final-request
check that overflow protection makes.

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
[What it costs](../README.md#what-it-costs) explains the preserved-thinking constraint `compact`
answers. In short: on Claude routes that enforce Anthropic's
[prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks),
a thinking block sent back from an earlier turn is checked against the content that preceded it when
it was produced, so an edit to that earlier content invalidates the thinking blocks after it. On the
Anthropic Messages and Bedrock Converse protocols, when thinking is on and the model is recognized as
supporting thinking-block binding (normally Claude 5.1 or later), acf-opencode by default, unless
overridden, sets the request's `prefix_mismatch_behavior` parameter to `"drop_block"`, so a supporting
API drops the invalid blocks rather than rejecting the request for that mismatch; the model loses that
earlier reasoning. On an API that runs the check with the parameter unset, a failed check has the
behavior Anthropic documents for the model: rejection or, for some models, acceptance and billing of
the stale blocks. `compact` aims to change earlier context at fewer points: its scheduled checkpoints
come less often by default, and its Structured Context Renewal prepares the whole working context in
one deliberate pass. If the agent's retained context and syntheses leave a gap in what the next stage
needs from its earlier reasoning, which may not carry through the edit, it can put that in
`execute-management`'s `continuity` argument, which stays with the tool call as written; this does not
restore dropped thinking blocks. Any applied edit to earlier context can also break the provider's
reuse of cached input, in every mode.

We run Claude on routes that enforce the prefix check in `compact`, and GPT models mostly in
`optimize`; these are our choices, not defaults. If Anthropic removes or fixes preserved thinking, we
will revisit that mapping, with the aim of moving those models back to `optimize`. Anthropic
documents this binding; we know of no equivalent documented binding for the other models we run,
though that is not proof that they keep all earlier reasoning.

ICM never selects `compact` by itself: with no mode configured it uses `cyclic`, and `auto` chooses
only between `optimize` and `cyclic`. To run a model in `compact`, add a rule under
`contextAwareness.modelModes`. Keys are exact: a `provider/model` key is checked before a bare model
ID, and neither matches later model versions, so add a rule for each model you use. `agentOverrides`
can also set a mode per agent (see
[Per-agent and per-model settings](configuration.md#per-agent-and-per-model-settings)). Under
request-only notice delivery `compact` is not available: a request that would otherwise use `compact`
uses `optimize` instead ([Notices](configuration.md#notices)).

## Thresholds and phases

Percentage thresholds are percentages of **usable capacity** (see
[OpenCode settings](configuration.md#opencode-settings)); compact's own threshold can instead be a
token reserve (`compactThreshold`).

| Setting | What it does | Default |
|---|---|---|
| `contextAwareness.thresholds.managementPhase` | Opens a capacity management phase | `90` |
| `contextAwareness.thresholds.critical` | Shows the near-limit notice | `94` |
| `contextAwareness.thresholds.advisory` | Shows an advisory notice when utilization reaches it, then not again until utilization has fallen back below it; set it under `managementPhase`, or `0` to turn it off | `0` |
| `contextAwareness.accumulationInterval` | Work between assessment checkpoints, per mode | `cyclic: 0`, `optimize: 150000`, `compact: 250000` |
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
