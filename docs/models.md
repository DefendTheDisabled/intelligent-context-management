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
| Claude Opus, Sonnet and Fable 5.x | Exact for Opus 5, Sonnet 5 and Fable 5.1; later 5.x versions by family rule | Fully supported; in daily use |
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
