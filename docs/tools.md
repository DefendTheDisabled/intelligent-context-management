# Management tools

The tools the agent manages its context with, and what it sees while it does. When the agent can
use them is in [modes.md](modes.md); the operator's commands are in [commands.md](commands.md).

## Tools

ICM gives the agent four tools, usable only during a management phase. The first three **stage**
operations; `execute-management` applies everything staged as one transformation.

- **`extract-distill`** replaces the content of one tool output, or the returned content of an
  asynchronous Task callback, with passages ICM copies verbatim between start and end strings the agent
  names (extraction), a summary the agent writes of what the work ahead needs (distillation), or both.
  The tool call, and a callback's task record, stay in place. Best for research material, file reads
  and other content whose findings should stay. Settings: `tools.distill`.
- **`compress`** replaces a contiguous range of messages (the agent's text and reasoning, its tool
  calls and their results) with a synthesis the agent writes, which becomes a compressed block
  (`bN`). In `preserve`, the agent designates which messages in the range, or which individual
  synchronous tool outputs, the operation keeps verbatim and carries into the managed context; a
  preserved tool output keeps its message's text and reasoning with it, and an asynchronous Task
  callback is preserved by its message reference. Protected user-authored messages and outputs
  protected from compression are kept the same way. Each earlier block inside the range is either
  carried unchanged, by ending a line of the synthesis with `(bN)`, or rewritten, by naming it in
  `replace`. Best for completed task sequences, exploration and long exchanges.
- **`prune`** removes the content of tool outputs, or of Task callback regions, that no longer serve
  the work, leaving a short stub in each one's place; it also removes the compressed blocks (`bN`) the
  agent names, entirely. None of the removed content stays in context. Best for noise and
  content already fully used.
- **`execute-management`** applies the staged queue as one transformation. Its optional `continuity`
  argument carries corrections or understanding the retained context does not state; its optional
  `refreshInstructions` argument lets the agent consolidate instruction updates that arrived during
  the session.

**Applied calls show a shorter form.** Once a staged `compress` or `extract-distill` is fully
applied, its summary or distillation lives in the result, so the old tool call no longer carries a
second copy. An applied `compress` call shows its input without `content.summary`, with
`"applied_as": "b7"` as its last key. That key records which block the call became; it does not say
the block still exists, since later management can replace it. An applied `extract-distill` target
shows `[this text is a placeholder stub; the distillation was applied to this target]` in place of
its distillation. ICM shows the shorter form only when the call's whole input then gets shorter and,
when counting works, also counts fewer tokens. Rejected, cleared and partly applied calls stay whole.
OpenCode's storage keeps every input unchanged, and undoing the application restores the full text.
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
