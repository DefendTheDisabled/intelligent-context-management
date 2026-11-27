# Management tools

The tools the agent manages its context with, and what it sees while it does. When the agent can
use them is in [modes.md](modes.md); the operator's commands are in [commands.md](commands.md).

## Tools

ICM gives the agent four tools, usable only during a management phase. The first three **stage**
operations; `execute-management` prepares the staged queue and applies the result it accepts as one
transformation. Each staging call is validated when it is made, against the queue the earlier calls
built.

- **`extract-distill`** replaces the content of one tool output, or the returned content of an
  asynchronous Task callback, with passages ICM copies verbatim between start and end strings the agent
  names (extraction), a summary the agent writes of what the work ahead needs (distillation), or both,
  in which case the distillation covers the rest. The start and end strings must identify the passage
  unambiguously in that output: ICM looks for a unique start in the content and a unique end after
  that start, trying exact matches before case-insensitive ones, and copies everything between them,
  boundaries included. The tool
  call, and a callback's task record, stay in place; the record keeps the task's outcome (whether it
  returned a result or an error) and the link to the subagent's session. Best for research material,
  file reads and other content whose findings should stay. Settings: `tools.distill`.
- **`compress`** replaces a contiguous range of messages (the agent's text and reasoning, its tool
  calls and their results, and Task callback messages) with a synthesis the agent writes, which becomes
  a compressed block (`bN`). In `preserve`, the agent designates which messages in the range, or which
  individual synchronous tool outputs, the operation keeps verbatim and carries into the managed
  context; a preserved tool output keeps its tool call and its message's text and reasoning with it,
  while the message's other outputs can still be compressed, and an asynchronous Task callback is
  preserved by its message reference. Protected user-authored messages and outputs protected from
  compression are kept the same way. Each earlier block inside the range is either carried unchanged,
  by ending a line of the synthesis with `(bN)`, or rewritten, by naming it in `replace`. Best for
  completed task sequences, exploration and long exchanges.
- **`prune`** removes content that no longer serves the work. It replaces an ordinary successful tool
  output with the stub `[Output removed — information served its purpose]`, keeping the call and its
  input so the agent can see what was run, and replaces a Task callback region's content with a short
  stub, keeping the task record. For other tool forms, such as a failed call, it can instead scrub
  input fields or omit the whole part. It also removes the compressed blocks (`bN`) the agent names,
  entirely. None of the removed content stays in context. Best for noise and content already fully
  used.
- **`execute-management`** prepares the staged queue and commits the result as one batch; preparation
  can exclude some staged operations from the batch. If preparation or commit is refused, no edits
  apply, and a later failure to report the result does not undo an accepted batch. It applies only in a
  response of its own: in a response that also calls `compress`, `prune` or `extract-distill`, it applies
  nothing and leaves the queue as those calls staged it, for an `execute-management` in a later response.
  Its optional `continuity` argument carries
  corrections or understanding the retained context does not state; its optional
  `refreshInstructions` argument lets the agent consolidate instruction updates that arrived during
  the session.

**Applied calls can show a shorter form.** Once a staged `compress` or `extract-distill` is applied, its
summary or distillation is carried by its product (the block, or the distilled target), so the old tool
call need not carry a second copy. A qualifying applied `compress` call shows its arguments as `{}`, and
its result as a note from ICM recording the block its summary became, for example `ICM · This call's summary became
block b7, after which ICM pruned this call's arguments (topic "auth findings", range msg0012 to msg0040).` The note
records which block the summary became; it does not say the block still exists, since later management can replace it.
A `compress` call takes this form once `execute-management` has applied it, or has applied later
management in the same session; one that overflow protection applied keeps its full form until then. While a call is
staged it shows its real arguments and its `Queued …` result. An applied `extract-distill` target
shows `[this text is a placeholder stub; the distillation was applied to this target]` in place of
its distillation. ICM shows the shorter form only when what the call shows then gets shorter (for
`compress`, its arguments and result together) and, when counting works, also counts fewer tokens.
Rejected, cleared and partly applied calls stay whole. An applied `compress` call whose result is later
pruned or distilled shows its full arguments beside that new result; an applied `extract-distill` call
keeps its placeholder when its result is pruned. A new `compress` call missing `content` or
`content.summary` is refused with a message saying what the field holds and, while this display is on,
that ICM can prune an applied call's arguments from its display and a new call carries its own. OpenCode's storage keeps every input and result unchanged, and undoing the application
restores the full text.
`tools.settings.appliedCallPlaceholders: false` turns this off; ICM reads it when it activates for a
project, so a project already active keeps its value until it is rebuilt. `opencode reload` rebuilds
every project loaded on that OpenCode service, cancelling their pending permission prompts and forms;
restarting the service also works. Reload applies a changed setting; installing a different ICM build
is a service update, not a reload.

**Asynchronous Task returns are reached at two scales.** When a background Task finishes, OpenCode
delivers its result as a callback message rather than a tool output. Its returned content is
addressed by a compound reference such as `msg0042-task_result`, for `prune` and `extract-distill`;
its message reference, `msg0042`, is what `compress` ranges and `preserve` take. A raw region needs
no promotion unless `task` is in `tools.settings.protectedTools`; when it is, `icm-cmd promote
msg0042`, run in a management phase once the callback is past the recent-step hold, grants the region
for that phase, provided promotion is enabled (`contextAwareness.promotion.enabled`, on by default). That protection covers the region in every form, raw or already distilled. While
`protectedDistilledOutputs` is on, a region already replaced by `extract-distill` also needs a phase
grant before further body management, even when `task` is not protected.
Body operations replace only the named region and keep the surrounding task record, so the outcome
and the child session handle survive and the full transcript stays retrievable.

**Permissions.** Each staging tool can be set to `"allow"` (registered; the default) or `"deny"` (not
registered) in `icm.jsonc`; `"ask"` from older configs behaves as `"allow"`. ICM does not prompt on
its own, but OpenCode's permission rules still apply to its tools. To exclude `prune`,
`extract-distill` or `compress` from one agent only, deny it in that agent's OpenCode permission
rules; ICM's guidance for that agent then leaves it out too:

```jsonc
{
    "agents": {
        "my-agent": {
            "permissions": [{ "action": "compress", "resource": "*", "effect": "deny" }]
        }
    }
}
```

Denying `execute-management` alone removes that tool but leaves ICM's guidance unchanged, so deny the
staging tools instead.

## What the agent sees

ICM labels the conversation's numbered messages with stable references (`msgNNNN`) that its tools
target; labels are not emitted while `compress` is denied in `icm.jsonc`. While managing, ICM shows
where the agent's context sits in a `<context-topology>` summary, by *band*: each fifth of the
history by position. `icm-cmd enumerate` lists
individual outputs, callback regions and blocks with their sizes and protection. ICM's notices reach
the agent as ordinary stored messages (see [Notices](configuration.md#notices)).
