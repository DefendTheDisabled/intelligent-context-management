# Commands

The operator's `/icm` commands and the agents' `icm-cmd` command line.

## Commands

These are for you, the operator. Their output appears in chat as notes that the model does not see.

| Command | What it does |
|---|---|
| `/icm`, `/icm help` | Show the commands, what undo restores, and how to switch ICM off and on |
| `/icm context` | Token usage by category (system, user, assistant, tools), management savings, and the protection in force |
| `/icm stats` | This session's figures: tokens managed (an estimate), managed tool outputs, messages omitted now, and when management last ran. There is no total across sessions |
| `/icm sweep` | Prune all tool outputs since the last user message; `/icm sweep 10` prunes the last 10. Honors `commands.protectedTools`, `protectedFilePatterns`, `protectedUserMessages` and step protection; outputs it cannot or may not prune are skipped and reported. Needs ICM to have prepared the session since OpenCode started: send a message first |
| `/icm import [--apply] [<packet>]` | Convert a session from ICM's earlier, unpublished line for OpenCode 1.x; a dry run unless `--apply`. Of use only to those who ran that line: bring the session in with OpenCode's own 1.x importer first, then run this before anything is sent in it |

`context`, `stats` and `sweep` answer only in a session ICM manages.

Agents use a separate command line, `icm-cmd`. It reaches the OpenCode process serving that agent
through ICM's local IPC server, a connection on the same machine, using identities OpenCode sets in
the shell's environment. Apart from `version`, it therefore works only in a shell OpenCode created for
a managed session: the agent's own shell tool, or the session's `!` shell; an ordinary terminal has
none of those identities. Its session commands act only on the session whose shell runs them. Entered
as `/icm <command>`, the agent commands answer that they are agent commands, and `/icm version` shows
the help.

| `icm-cmd` command | What it does |
|---|---|
| `init-management` | Enter a management phase (see [Modes](modes.md#modes) for when it is available); with one already open, it says so and succeeds |
| `promote <ref> [<ref> ...]` | Make protected content eligible for the current management phase |
| `enumerate [tools\|regions\|blocks] [<msgNNNN> ...] [--sort size]` | During management, list items with their size, position and protection |
| `queue-clear [prune\|extract-distill\|compress]` | Clear the staged queue, or one tool's operations |
| `context-status` | Report the current phase, the context figure and the distance to the next checkpoint |
| `reset` | Start an in-session reset (`contextAwareness.reset`); its method arrives in the command's own result |
| `log-sweep [--status] [--snapshot-plain-days N]` | Log maintenance, not context management (see [Log retention](configuration.md#log-retention-and-icm-cmd-log-sweep)) |
| `version` | Show a packet's ICM version, the commit it was built from, and its host pin: the acf-opencode commit whose context API the build was made against. This records the build; it does not read the OpenCode you are running. In a managed session's `!` shell it answers for the packet that session loaded; from an ordinary terminal, `bun <packet folder>/cli.js version` answers for the packet you name |
