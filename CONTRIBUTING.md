# Contributing to Intelligent Context Management (ICM)

ICM follows ACF's shared contribution policy, the [hub's CONTRIBUTING.md](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/CONTRIBUTING.md): read it first. If you are an agent, load the [`contributing-to-acf` skill](https://github.com/DefendTheDisabled/agentic-collaboration-framework/blob/main/skills/contributing-to-acf/SKILL.md). This file adds only what is particular to ICM.

ICM changes what agents see and how their context is transformed. When it fails, it usually fails silently: the tests pass and requests still send, but agents reason worse. An earlier reasoning block is dropped, the prompt cache is broken, or a summary loses a detail. Or ICM credits a removal with room it never freed. So the evidence ICM asks for is about **what agents do** and **how tokens are counted**, not only whether the tests pass.

## Scope

- **Host.** ICM 3.x runs only on [acf-opencode](https://github.com/DefendTheDisabled/acf-opencode): this version on release `v2.4.3-acf.1` or later, and ICM 3.1.0 on `v2.2.5-acf.1`. On stock OpenCode, ICM reports itself inactive and manages nothing. That is by design, not a bug. On stock OpenCode, or when ICM is disabled, it still creates its example `icm.jsonc` (when no global settings file exists) and its log folder, which stays empty on a fresh start with diagnostics off. ICM 2.x, for OpenCode v1, is retired.
- **Platforms.** Windows 10 is the qualified platform. Linux is not yet qualified for ICM 3.x, and macOS is untested. Reports and fixes for either are welcome; say which platform they concern.
- **Gemini.** ICM has no qualified tokenizer for first-party Gemini routes, so it estimates their token counts. A tokenizer contribution meeting the standard below is the way to change that.
- **DCP.** ICM began as a fork of [DCP (Dynamic Context Pruning)](https://github.com/Tarquinen/opencode-dynamic-context-pruning) and is developed independently. DCP's own issues belong in its repository.

**ICM or acf-opencode?** The host owns the context API ICM builds on: session ownership and handover, `/compact`'s refusal while ICM manages a session, and how ICM's records are stored. A problem there goes to acf-opencode, unless ICM gives the host a wrong answer. ICM owns management phases, its tools and notices, `icm-cmd`, overflow protection and token counting. Resuming v1 sessions goes through OpenCode's own importer first and ICM's `/icm import` second; say which step failed.

## Version and logs

- **Version:** from a terminal, run `bun --no-env-file --config=<your installed ICM folder>/bunfig.toml <your installed ICM folder>/cli.js version` (the two flags keep the folder you run it in from adding its own `.env` or `bunfig.toml`, as `icm-cmd` does). In a session's `!` shell, `!icm-cmd version` also works, but its output joins the conversation the model sees. It prints ICM's version, the commit the packet was built from, and its host pin: the acf-opencode commit whose context API the build was made against, not a reading of the OpenCode you are running.
- **Settings:** ICM reads `icm.jsonc` from up to three places: global, `$OPENCODE_CONFIG_DIR`, and the project's nearest `.opencode` folder. [Where settings live](docs/configuration.md#where-settings-live) gives the order and rules. Restart the OpenCode service so every project picks up a change.
- **Logs:** under `$XDG_DATA_HOME/opencode/log/icm/` (by default `~/.local/share/opencode/log/icm/`, on every platform, Windows included), beside OpenCode's own log files. They are **off by default**:
  - `"debug": true` writes `daily/<date>/<date>_<sessionID>.log`;
  - `"snapshots"` writes `context/<sessionID>/*.json`, which is the **whole conversation**.

  ICM's warnings also appear in OpenCode's own log and as notifications.

## Checks

You need Node and npm for development, and Bun 1.4.2 or later to build the installable packet and for the tests that run acf-opencode's own code. Clone with full history (not `--depth 1`): some tests read earlier versions of ICM's files. Some commit messages, and some recorded evidence and fixture names in the files, name commits by IDs from before publication, in ICM's own history or in acf-opencode's; both histories were prepared for publication, and those IDs do not resolve in the public repositories.

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run test:public            # no acf-opencode clone needed; CI runs this
npm run build

# The type check and the full suite compile against an export of acf-opencode's context API,
# taken from an acf-opencode clone that holds the commit c0-pin.json names:
export ICM_HOST_REPO="$HOME/src/acf-opencode"
npm run c0:export              # again when c0-pin.json changes
npm run typecheck

# Tests that run acf-opencode's own code also need Bun 1.4.2 or later:
export ICM_HOST_BUN="$HOME/.bun/bin/bun"
npm test
```

The paths are examples. `npm run typecheck` needs only the export; `npm test` needs the export, and its files that run host code fail or skip naming whichever variable is unset. [tests/README.md](tests/README.md) gives the full setup, including the optional v1 oracles and the few tests that need maintainer-only commits.

- Install with the flags shown, as INSTALL and CI do. Plain `npm ci` has left a stale dependency before.
- `npm run format:check` is not yet passing on the tree, so it is not a required check for now.
- The suite makes no provider calls and gives each test file an isolated settings home. One host-import instrument, used by the full suite's v1-import tests, runs `bun install` once, so its first run needs the network. Keep new tests free of provider calls.
- **OpenCode runs ICM under Bun, but the suite runs under Node.** If your change touches asset loading, WebAssembly, the filesystem or process behaviour, also check it under Bun. A Node-only pass has missed a Bun-only failure before.
- **To run your branch in a real session**, build the packet ([INSTALL.md, *Get the ICM packet*](INSTALL.md#2-get-the-icm-packet)). Install it in a separate OpenCode settings home, not the one you work in.
- CI runs the build and `npm run test:public` on Windows for pull requests to `main`. A maintainer approves CI for first-time contributors. Maintainers run the type check and the full suite before merging.

## Straight to a pull request, or an issue first

The shared policy's rule applies. Here is how it reads for ICM.

Most of ICM's code runs on every request. A **bug fix may still go straight to a PR** when all of these hold:
- it corrects a defect: ICM crashes, hangs, errors where it shouldn't, or does something its documentation or tests contradict;
- it comes with a test that fails without it;
- it changes none of the areas below.

A counting fix that moves ICM's figure toward the provider's reported usage qualifies, if it states the direction of the remaining error. A change to *which* counting basis applies, or to how overflow does its arithmetic, does not.

**Always an issue first here:** model or tokenizer support (open a model-support issue), and changes to any of the areas below, which also need an agreed design.

**Design first** for changes to:
1. **Anything the model reads:**
   - system and mode prompts;
   - tool descriptions and schemas;
   - notices;
   - tool results, refusals and the placeholders that replace applied calls;
   - `icm-cmd` output and help.
2. **How management works:**
   - staging and `execute-management`;
   - what may be managed;
   - protection and promotion;
   - phases, thresholds and checkpoint cadence;
   - the order of overflow recovery.
3. **Counting:** the counting basis, overflow arithmetic, reasoning-token credit. Adding a model is not a design change: open a model-support issue and follow the standard below.
4. **Saved state:** new fields, format changes, restoring after a restart, importing older sessions.
5. **The context API with acf-opencode:** coordinate the two issues. acf-opencode publishes accepted changes at its releases, so an ICM change that depends on one waits for that release before it can merge.
6. **New dependencies, settings or defaults.**
7. **Anything that removes or rewrites agent content without the agent deciding.** ICM deliberately removed DCP's automatic deduplication, write supersession and error purging, because they removed content without the agent deciding. A proposal must show its target is reliably noise **and** common enough to justify bypassing the agent's judgment.
8. **Message numbering.** Rules are versioned, and existing history is never renumbered.

**Interfaces other components rely on.** Some examples:
- **Agent-facing names:**
  - the management tools and their parameters (`compress`, `extract-distill`, `prune`, `execute-management`);
  - the `icm-cmd` commands;
  - the `msgNNNN` and `bN` ref forms.

  ACF's prompts and skills name these, and agents cite refs in their own summaries and notes.
- **acf-opencode's context API:** ICM's hooks (`preRender`, `project`, `floor`, `prepared`) and its synchronous `owns` answer, which decides which sessions ICM manages.
- **Settings:** the `icm.jsonc` keys in `icm.schema.json`, which users' settings files depend on.

## Non-goals and rejected ideas

ICM optimizes reasoning and the continuity of reasoning, not token counts or context utilization. Its management decisions are the agent's. Each of these ideas has been weighed and rejected. A proposal to revisit one must answer the recorded reason:

| Rejected idea | Recorded reason |
|---|---|
| Turning `icm-cmd` commands into registered tools | The separate command line deliberately keeps agents from managing on impulse. |
| A recall or retrieval store inside ICM | Retrieval belongs to a state system; ICM manages what is in context now. |
| Applying a staged queue automatically when the phase closes | It overrides the agent's decision not to commit. |
| Keeping staged queues across a restart | A restored queue has no live phase. Settled effects persist; uncommitted decisions don't. |
| Automatic quality scores, forced verdicts at checkpoints, utilization targets | No proxy shows when management improves reasoning. Checkpoints create the opportunity, and "nothing to manage" is a valid answer. |
| Bytes-per-token coefficients or a global correction factor in place of a qualified tokenizer | Nothing shows which direction such a factor errs in. If it over-credits a removal, overflow protection can send an oversized request. |

## What must still hold

Name in your PR which of these your change touches, and how you checked each:

- **Reasoning continuity.** A request that sends but silently drops earlier reasoning is not equivalent. Changing bytes earlier in the conversation breaks the cached prefix, and on some providers it discards the model's kept reasoning.
- **Conservation.** Nothing is lost silently. An operation that cannot complete refuses.
- **The agent decides.** Management tools only stage; `execute-management` applies the staged queue. User-authored messages stay protected unless the agent promotes them.
- **Sendability.** If a request would exceed the model's input limit, overflow protection applies the staged queue, then withholds recoverable output. It ranks what it withholds by how safely it can be recovered, never by content.
- **Stable references.** `msgNNNN` and `bN` refs never change in existing history. Only messages the agent sees are numbered.
- **Restart.** Settled effects survive a restart; phases, promotion grants and staged queues do not. Test restoration from empty in-memory state.
- **Works without ACF.** Prompts may name ACF capabilities, but must spell out the action. acf-opencode is ICM's one required dependency.

## Never

- **Session data in a contribution:** session transcripts, context snapshots, whole debug logs, session databases, credentials, account identifiers or private paths. This applies to issues, PRs, fixtures and tests alike.
- **Request-only content under `refuse`:** in compact mode, never send the model content that history does not store and reproduce. This barrier protects reasoning continuity and caching, and only the maintainer changes it.
- **Silent loss:** don't fabricate counts, credit removals that could not be counted, or swallow a failed operation.
- **Direct history edits:** never write stored history. What the model sees changes only through the context API, as records.
- **Changing session ownership:** don't make the `owns` answer asynchronous or partial, or hand a session over except through the configured agent exclusion.
- **Unprotected requests:** never let a request exceed the input limit without overflow protection attempting recovery and reporting the outcome visibly.
- **Network calls or telemetry,** and writing conversation content to disk while diagnostics are off.
- **Extra machinery in token counting:** runtime downloads, subprocesses, native binaries or credential reads.
- **Hard ACF dependencies:** no hard runtime dependency on ACF components such as AGENTS.md, skills, or the state and coordination systems.
- **Text nobody can act on:** add no text an agent or user cannot act on. Diagnostic detail belongs in the debug log.
- **Incompatible code:** don't copy code under a licence incompatible with MIT. This includes DCP code written after DCP changed to AGPL-3.0 on February 3, 2026. ICM's existing DCP-derived code, including code written after that change, is used under the MIT licence with Daniel Smolsky's permission (see THIRD_PARTY_NOTICES.md); that permission does not cover copying further DCP code.
- **Weakened tests:** don't weaken a prompt-text test or a negative control to make a change pass.

## What ICM adds to the PR elements

- **Verification:** the acf-opencode release or commit, your OS and Bun version, and the checks above.
- **Cost when nothing fails:** anything on the request path runs for every request of every managed agent, and ICM is built for 50 or more concurrent agents.
  - Measure per-request time at sessions of about 1K, 5K and 20K messages against the default branch, under Bun, with repeat counts.
  - Report resident memory.
  - **Per-request work must not grow with the size of the whole history.**
- **Counting changes:** state the counting basis and the **direction** of any remaining error. Over-crediting what a removal frees is the dangerous direction: ICM then believes it made room it did not, and can send an oversized request. Compare with the provider's reported usage (input, cache read and cache write together).
- **Provenance:** tokenizer data is third-party material, usually under its vendor's own licence, so it is "ask first" under the shared policy. Name its upstream source, revision and licence. Add the licence text to `lib/accounting/licenses/` and an entry to `NOTICES.md`.

## Prompt text

The shared policy's rules for model-visible text apply. For ICM, also:

- Edit the sources in `lib/prompts/*.md`; `scripts/generate-prompts.ts` compiles them. Never edit `*.generated.ts`.
- Exact sentences are pinned by `tests/prompt-text-contract.test.ts` and the `*-prompt-fences.ts` files. In the same PR, update them on purpose, asserting that the new text is present and the old text is gone.
- **The setup for your runs** includes the ICM mode (`optimize`, `cyclic` or `compact`) and the state ICM text appears in: work phase, an assessment checkpoint, or management, at a stated context size. Text written for one phase is read in that phase.
- **Cost:** ICM's prompts and tool descriptions are sent with every request of every managed agent. Any change breaks every session's cached prefix once. Each token must earn its place by its effect on behaviour.
- **ICM's style:**
  - set up the agent's judgment rather than list instructions;
  - put the check that stops an action before the verbs that start it;
  - give each function one home: shared judgment and summary quality in `system.md`, each operation in its own tool description;
  - leave the deliberate emphasis words ("thoughtfully", "with care") in place unless you have evidence against them;
  - keep the names distill, compress and prune, which are defined to mean different things;
  - describe ICM's labelled `ICM ·` messages by what they are, not by what they are not.

## Adding a model or tokenizer

ICM counts tokens locally to decide what is worth managing and to keep each request under the model's input limit. A counter is only as good as its evidence. **To add one, meet all four parts of this standard.** The contributor supplies this evidence, because the provider access it needs is theirs.

**1. Form and cost**
- Use a compact, compiled form:
  - a packed table for ICM's shared WebAssembly engine, produced with `tools/bpec-pack`. The engine's Rust source is `tools/bpec-wasm`, used at build time only.
  - or a compiled WebAssembly counter.

  Don't parse vocabulary JSON at runtime, and don't add heavy JavaScript tokenizer packages.
- Keep resident memory at or below about **29 MiB per model on Bun**, after loading. Report packed and unpacked bytes, cold start, first and warm count on a 256 KiB body, and transient peak on a large body.
- The counter loads only when a route selects it. A missing or corrupt asset affects that route only.
- No network access, subprocesses, native modules or credential reads.
- Counts are byte-identical on Node, Bun on Windows and Bun on Linux.

**2. The counting rule is correct (offline)**
- Pin the official upstream tokenizer: its repository, revision, file hashes and licence.
- The counter must give **zero mismatches** against the official reference implementation on a corpus covering:
  - empty text;
  - trailing spaces and tabs;
  - LF runs of 16, 17, 31, 32, 33 and 64;
  - CRLF;
  - special-token strings appearing in ordinary text, which count as text;
  - text sensitive to the Unicode version and to normalization;
  - code, multilingual text, CJK, and emoji with zero-width joiners;
  - large bodies;
  - any seams in the reference implementation, such as chunking limits.
- Label known limitations as expected mismatches and report them; never drop them silently.
- Include a **wrong-asset control** that fails on the same comparison, to show the check can fail.
- Count the raw body only: no chat template, and no start, end or frame tokens.

**3. The provider uses it (route evidence)**

Agreement offline shows the rule is right, not that a provider serves that tokenizer. To register a route as `exact`, measure that route:
- Use the provider's token-count endpoint, or paired requests that are identical except for the body, against a fixed control body.
- **Commit your predictions and your decision rule before the first request.** The commit order is the proof.
- Score at least one rival tokenizer on the same rows. Choose rows where the rivals disagree; a row they all agree on proves nothing.
- Measure the body as the final user message. Also measure it as a tool result if the registration depends on that position: most of what ICM counts is tool output, and one transport has been found to change tool-result text in transit.
- **Commit the raw usage figures, with secrets removed,** so a reviewer without provider access can re-derive your verdict. State the number of requests and their cost.
- Use synthetic or public text only. The evidence script never reads or handles credentials: OpenCode authenticates the route as usual.
- Evidence covers **one route.** Nothing carries over from a sibling route, another tier or a model-family name. Record what would require the route to be qualified again.
- Without route evidence, register a declared **class proxy** with its limits stated, or leave the route on the fallback estimate.

**4. Registration and packaging**
- Add an entry to `lib/accounting/model-registrations.ts` with:
  - its admission level (`exact`, `qualified-proxy` or `class-proxy`);
  - its profile;
  - an `evidenceRef` pointing to your evidence, committed in this repository (for example `testing/model-tokenizers/<route>/`). Some existing registrations and the Claude engines' inventory entries name maintainer-held results that are not in this repository (`lib/accounting/licenses/NOTICES.md` §5); a new registration commits its own.
- Test:
  - selection through the real registry;
  - a confusable or unknown route;
  - a missing or corrupt asset;
  - the packed inventory (`npm pack --dry-run` must list the asset).
- Management and overflow protection use the same counting basis for the route.

**Gemini.** Google's SDK maps Gemini 3.1 and 3.5 to the Gemma-4 E4B tokenizer, and ICM already ships a conformant Gemma-4 table. For a first-party Gemini 3.x route, the work is mostly route evidence (part 3) and registration. No Gemini 4 mapping has been published, so Gemini 4 first needs a candidate tokenizer whose counts match the route.

## Claims about benefit

The shared policy's evidence rules apply. For ICM, the difference between arms that most often goes unstated is **how much text survives**: when ICM is compared with compaction or another manager, a lead at unequal retained size is not evidence of better selection. And token reduction alone is not an improvement.

## Reporting a problem

Beyond the shared policy's bug and behaviour reports, include:

- **The ICM situation:**
  - the ICM version (above);
  - the model as configured (`provider/model`);
  - the ICM mode;
  - any non-default `icm.jsonc` settings;
  - the output of `icm-cmd context-status`.
- **The exact ICM text the agent received:** the notice, phase line, refusal or tool result.
- **For counting problems:** the provider's reported usage for the request beside ICM's figure.
- **For "the agent managed badly":** what ICM showed the agent, and why that presentation, rather than the model's own judgment, led there.
- **Debug log lines:** turn on `"debug": true`, reproduce, then quote the lines you need after reading them. The log is mostly metadata, but it includes your username in paths, project folders, and some command or error text.

## Vulnerabilities

ICM assumes a trusted local machine. An agent's `icm-cmd` session commands act only on the session whose shell runs them, and commands that change ICM's state first check that OpenCode still records the agent's invocation as running. Someone who copies a shell's credential during that invocation could still read that session's ICM status and enumerate it, or start a log sweep, which acts on the whole process's log folder, until the ICM listener that issued the credential closes (normally at the next service restart). Processes running as the same OS user are out of scope. Report these privately, as the shared policy says:

- a caller reaching ICM's local IPC without a valid credential;
- `icm-cmd` reaching a session other than the one whose credential it holds;
- a command that changes ICM's state passing ICM's liveness check when OpenCode had already recorded its invocation as ended;
- protected content removed by deliberate management without the agent's promotion (overflow protection may withhold protected output to keep a request sendable; the output stays in storage, by design);
- conversation content written to disk while diagnostics are off;
- on Linux or macOS, a folder ICM creates ending up readable beyond its owner (ICM does not enforce owner-only permissions on Windows);
- path traversal or overwrite in the archive reader or log maintenance;
- packet or tokenizer-asset verification accepting tampered bytes;
- a way for untrusted content (a tool result, a file, model output) or a caller without a valid credential to corrupt stored session history or the context records, or to make ICM act on forged ICM markers.

A data-loss or corruption bug with no such actor, such as a race between your own sessions, is an ordinary bug: report it in a public issue.

Not vulnerabilities:
- an agent misusing its own session's management tools;
- a copied credential reading or enumerating its session, or starting a log sweep, while the listener that issued it is running, as described above;
- anything that needs the attacker already running code as the same OS user, or able to edit the user's settings.

## How your pull request lands

ICM **merges** accepted pull requests into the **default branch**, so your commits and authorship stay in its history. `Closes #N` works here.

**Commit form:** `area: concrete action`, where the area is the part of ICM, for example `floor`, `accounting`, `prompts`, `tools`, `tests` or `docs`. In the body, say what changed, why and where, and cite the issue. ICM's own history uses this form, alongside internal change-proposal labels you need not imitate.

After review, a maintainer runs ICM's further integration checks. A change to runtime behaviour also gets a field pass on real sessions before it ships. Maintainers merge after review, and the merge commit names the PR and its confirmation. **Merged is not yet released:** releases are tagged versions of the default branch, and each names the acf-opencode build it was tested with.
