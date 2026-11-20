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
| `auto` | `optimize` for models whose context limit is at least `modeAutoThreshold` (300,000 tokens), otherwise `cyclic` | As the chosen mode |

A checkpoint is a short assessment inside work, not a management phase: the agent decides whether its
context needs management, and continuing to work is a valid answer. An agent can also open management
itself with `icm-cmd init-management`. In compact it can do so at any time during work. Outside
compact it gets one manual opening after ICM activates; a new checkpoint, capacity phase or overflow
phase renews it. Entering a capacity or overflow phase can also reset the work accumulated toward the
next checkpoint.

**Choosing a mode.** We run our newer Claude models in `compact`, and GPT models mostly in
`optimize`; these are our choices, not defaults. Edits that management makes to earlier context can
break the provider's reuse of cached input and, on Claude, can invalidate some of the model's
earlier thinking. Compact gathers the agent's edits into deliberate renewal
passes. Set a mode per model with `modelModes` or per agent with `agentOverrides` (see
[Per-agent and per-model settings](configuration.md#per-agent-and-per-model-settings)).

## Thresholds and phases

Thresholds are percentages of **usable capacity** (see [OpenCode settings](configuration.md#opencode-settings)).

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

A phase opened by capacity stays open while context is at or above the threshold. Below it, a phase
closes when the agent executes its staged queue, and can close when its turn ends. Executing an empty
queue closes the phase only in compact; in the other modes it reports that there is nothing to
execute. A queue still staged when its phase closes is discarded, not applied.

**Overflow protection** is separate from all of these. When a request risks exceeding the model's
input limit, ICM first tries a valid staged queue, which can include the agent's own syntheses, then
can withhold eligible recent tool output, within its limits, if more room is needed, replacing each
withheld output with a short notice; the original stays in session storage. It ranks
outputs by how safely they can be recovered, never by their content: first outputs that are safe to
re-run, such as reads and searches; then other tool output, whose re-run may differ or change state;
then results to recover from storage rather than re-run, such as Task callbacks and edits. It can
withhold output that is otherwise protected, and it summarizes none of it. Ordinary errored tool
results are not eligible. The request can still remain too large; if ICM still projects an overage,
it can warn that the request may fail.
`contextAwareness.overflowProtection` configures it.

`icm-cmd context-status` reports the current phase, the context figure and the distance to the next
checkpoint.
