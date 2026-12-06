# Supported models

ICM counts the text in a conversation locally to decide when to open management and how much an
operation frees. The provider's own usage figures stay authoritative: when a response reports usable
usage, that reading anchors ICM's figure, and local counts cover the stretch between readings. None
of this changes what the provider counts or bills. How a model's text is counted:

- **Exact:** the model's own tokenizer, checked against reference counts and, for the routes named
  below, measured on the live route. It covers message text, not every byte of a request.
- **Family rule:** a model without its own registration, recognized as a later member of a family ICM
  counts, is counted with that family's tokenizer. For Claude 5 or later, the model must have a
  recognizable Claude identity on a route ICM trusts for it; a gateway's label alone does not count.
  For GPT-5 or later (and matching Codex and o-series IDs), the provider must be `openai`. The
  tokenizer is exact for the measured members, and a well-founded estimate, not a measured match,
  for this one.
- **General estimate:** any other model, including a GPT-named model from another provider, is
  counted with an older Claude tokenizer as a general-purpose estimate.

| Models | Counting | Our use |
|---|---|---|
| Claude Opus, Sonnet and Fable 5.x | Exact for Opus 5, Sonnet 5 and Fable 5.1; later 5.x versions by family rule | Fully supported; in daily use; not through OpenCode's Claude Agent provider ([see below](#claude-agent-provider-not-supported)) |
| GPT-6.x | OpenAI's o200k tokenizer: exact on `openai/gpt-6-astra` and `openai/gpt-5.6-sol`; other GPT-5-or-later models by family rule | Fully supported; in daily use |
| DeepSeek V4.1 Flash | Exact on `opencode-go/deepseek-v4.1-flash` (also exact: `opencode-go/deepseek-v4-pro`) | Fully supported; in daily use |
| GLM-5.3 and GLM-5.3 Flash | Exact on `opencode-go/glm-5.3` and `opencode-go/glm-5.3-flash` | Exact counting; less exercised |
| Kimi K3 | Exact counter shipped for `opencode/kimi-k3` | Not exercised |
| Gemini | Exact only on Antigravity's Gemini 3.8 Flash route, `google/antigravity-gemini-3.8-flash-high`, measured to match Google's Gemma 4 vocabulary; every other Gemini model, Gemini 4 included, by general estimate | Not supported; see below |
| Other models | General estimate | Not tested by us |

Exact counting for the open-weight models applies to the routes named, each measured on its own
endpoint; the same model reached through another provider gets the general estimate until its route
is qualified.

**Removed reasoning.** When the agent removes earlier reasoning and ICM classifies the serving
provider and model as Anthropic-family from their IDs, or cannot identify them, ICM counts no tokens
as freed for that reasoning, because it cannot establish whether the provider counted that reasoning
toward the request's input.

**Gemini: not supported.** I can't maintain compatibility with Gemini models: my Google AI Pro
Antigravity OAuth is not accessible in OpenCode, and I don't have the budget to burn API-priced tokens
building support for a model I can't afford to use in my normal workflows. Google hasn't published a
Gemini 4 tokenizer, so ICM can only estimate Gemini 4 token counts.
If you need Gemini supported, it takes a contribution up to ACF and ICM standards: for Gemini 3.x, ICM
already ships the matching tokenizer table, so what's needed is route evidence and a registration (see
[CONTRIBUTING's Gemini note](../CONTRIBUTING.md)); Gemini 4 first needs a tokenizer.

On the Antigravity Gemini 3.8 route, the transport does not charge carriage returns in tool output
as ICM counts them: on a measured tool output with eight Windows (CRLF) line endings, ICM counted 18
tokens where the provider charged 3. So ICM over-counts such outputs there, which makes overflow
protection start early and over-credits what removing them frees.

**What counting costs.** The package carries one shared 934,801-byte WebAssembly engine with four packed
tokenizer tables (Gemma 4, used for the Antigravity Gemini route, 4,129,242 bytes; GLM-5.3 2,479,706;
Kimi K3 1,006,732; DeepSeek V4 Pro 984,733), and two Claude engines: a 628,342-byte one for counting,
and a 543,926-byte one kept only to restore older saved accounting. Counters load on demand, when a
selected model or a resumed session's saved accounting names them. When the four tables were added,
their four counting instances measured 24.56 MiB of steady WebAssembly memory together, not counting
compiled code or other process overhead. Their licences are listed in
[`lib/accounting/licenses/NOTICES.md`](../lib/accounting/licenses/NOTICES.md); two of them, GLM-5.3's and
Kimi K3's, are not OSI-approved licences.

**Adding a model:** see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Claude Agent provider: not supported

ICM 3.1.0 does not support OpenCode's Claude Agent provider (`claude-agent/*` models). That provider
runs Claude Code on your machine through Anthropic's Claude Agent SDK, so that OpenCode can use a
Claude plan's login ([OpenCode's provider docs](https://opencode.ai/docs/providers/)). ICM does not
exclude Claude Agent sessions automatically: while ICM manages such a session, OpenCode's own
compaction, `/compact` included, is off in it, but ICM cannot manage its context properly. To use
Claude with ICM, use a direct Claude provider; to keep Claude Agent, turn ICM off for that project.
Both routes are described below.

**Limits set by the Claude Agent SDK.** On this route, Claude Code keeps its own transcript of the
conversation and builds every request Claude receives. The SDK's documented input is new user
messages, plus resuming or forking Claude Code's saved transcript, optionally up to a chosen message
([Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript), checked December 1,
2026). It documents no way to give Claude Code an edited conversation history. ICM works by editing
what the model is sent. When an ICM edit to text or tool exchanges Claude has already seen breaks the
match between OpenCode's history and Claude Code's transcript, the provider restarts Claude Code, forks
its transcript at the last matching point with no unfinished tool call (or starts a new Claude session
if there is none), and sends the turns after that point as a quoted checkpoint in one user message,
followed by the new input. In that stretch, tool calls and their results become text, and Claude's
earlier reasoning is omitted, sometimes including reasoning from before the edit that the edit did not
change. On a direct Claude provider, an edit to earlier context can also cost the reasoning that
follows the edit ([What it costs](../README.md#what-it-costs)); what this route adds is the restart,
the quoted rebuild and the possible loss of reasoning from before the edit. And because Claude Code,
not OpenCode, builds the final request, with its own built-in prompt and messages, ICM can inspect
the request OpenCode prepares but not the one Claude Code sends, so its estimate is not a verified
bound on that request.
An isolated test reproduced the rebuild and the omitted earlier reasoning with the provider from
acf-opencode v2.2.5-acf.2, Claude Code 2.1.301 and a local test endpoint; it used no Claude account
and did not run OpenCode and ICM together.

**Problems on ACF's side, in acf-opencode's provider.** With acf-opencode v2.2.5-acf.2, four
further problems are in acf-opencode's copy of the provider, not in the SDK's interface. Claude does
not receive ICM's instructions in its system prompt. It does not see the inline message labels
agents use to name what they manage. Overflow protection can neither apply a staged queue
automatically nor set ordinary tool results aside, so a request that grows too large may fail. And
the provider puts Claude Code's own built-in prompt ahead of the agent's instructions (the SDK
documents a way to replace it, which the provider does not use), and in our test Claude Code added
its own messages to every request. These inputs can change how an agent behaves compared with a
direct route, and they are not in the request OpenCode prepares, which makes that behavior harder to
diagnose. ICM's notices and tools can still appear in such a session; that does not make it
supported.

**What proper support would need.** For use with a Claude plan, direct access to Claude with the
plan's login, so that OpenCode, not Claude Code, builds the request Claude receives, as it does on a
direct Claude provider. The SDK itself is the obstacle: with its current interface, Claude Code keeps
its own transcript and builds every request, so ICM, or any other harness or plugin design, reaches
Claude only as far as that interface allows, and any route through it keeps that limit. Within the
SDK, an input that accepted edited native turns and still-valid reasoning, with a matching change to
the provider, could avoid the restart and the quoted rebuild after an edit, keeping tool calls as tool
calls. Claude Code would still build the final request, and the provider problems above would still
need fixing, and overflow protection would still need qualifying on that route.

**Routes that work:**
- **Claude with ICM:** use a direct Claude provider, `anthropic` with an API key, or `amazon-bedrock`.
  These are configured separately and do not use a Claude Code login. When no mode is set, or the
  setting that wins is `auto`, ICM's built-in choice runs Claude 5.1 or later on them in `compact`,
  with notices stored ([Choosing a mode](modes.md#modes)).
- **Claude Agent without ICM:** set `"enabled": false` at the top level of the project's
  `.opencode/icm.jsonc`, or add `"-icm"` to the project's OpenCode `plugins` list, and restart
  OpenCode. This turns ICM off for every model in that project, not only Claude Agent. A session ICM
  managed switches to OpenCode's own compaction only after a successful handover at an eligible use;
  automatic and overflow compaction then follow OpenCode's `compaction.auto`. See
  [Switching to compaction, and back](acf-opencode.md#switching-to-compaction-and-back).
- **A ChatGPT plan with ICM:** OpenCode connects a ChatGPT Plus or Pro plan through its OpenAI
  provider: connect OpenAI, then choose **Sign in with ChatGPT** or one of the legacy Codex sign-ins
  (OpenCode's provider docs). Both use the `openai` provider ID. When no mode is set, or `auto` wins,
  ICM's built-in choice runs GPT-6.2 or later, recognized by the model ID sent to the provider, in
  `compact`, with notices stored.
- **OpenCode Go with ICM:** OpenCode Go is OpenCode's own subscription to open coding models
  ([OpenCode Go](https://opencode.ai/docs/go/)). You subscribe in the OpenCode Console; on acf-opencode
  v2.2.5-acf.2 the documented setup is then to run `/connect`, select **OpenCode Go**, enter your Go
  API key and choose an `opencode-go/*` model; the
  [current OpenCode Go guide](https://opencode.ai/docs/go/#how-it-works) describes selecting **OpenCode**
  and signing in with an OpenCode account. DeepSeek V4.1 Flash requires the workspace to allow
  **Global** under **Settings › Privacy › Regions** in the Console. On Go, ICM fully supports
  DeepSeek V4.1 Flash and counts GLM-5.3 and GLM-5.3 Flash exactly, though they are less exercised (see the table above). When
  no mode is set, or `auto` wins, ICM's built-in choice runs these models in `optimize` if the model's
  context window is at least `modeAutoThreshold` (300,000 tokens by default), and in `cyclic` if it is
  smaller or not known ([Choosing a mode](modes.md#modes)).
