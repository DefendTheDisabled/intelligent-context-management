<!--
Lead with what the change does and why. Each heading is an element of the shared policy (hub CONTRIBUTING.md section 5) plus ICM's own; delete a heading that does not apply. Every "tested" claim needs its command and result. ICM's rules: CONTRIBUTING.md.
-->

### What and why

Closes #

### Changes

### Verification

<!-- acf-opencode release or commit, OS, Bun version; each check you ran and its result (pass / fail / skip); what you could not run. -->

### The fix's test

<!-- Bug fixes: how you saw the new test fail without the fix. -->

### What must still hold

<!-- Which of ICM's commitments this touches (reasoning continuity, conservation, the agent decides, sendability, stable references, restart, works without ACF), with the check for each, or "unknown". -->

### Cost when nothing fails

<!-- Request-path changes: per-request time at ~1K, 5K and 20K-message sessions against the default branch, under Bun, with repeat counts; resident memory. -->

### Counting

<!-- Counting changes: the basis, and the direction of any remaining error, compared with provider-reported usage. Tokenizers: path to the committed evidence. -->

### Model-visible text

<!-- Prompt or other model-visible text: the runs with current and proposed text (mode, phase, context size, model, number of runs, every outcome), and the prompt-text tests updated. -->

### Provenance

<!-- Third-party material, with source, revision, licence and where its notices are; or "no known third-party material" after checking. -->

### How it was made

<!-- Material help from agents and what it did, with model family or ID where known; any review and what it changed; or "by hand". -->

### Confirmation

- [ ] No session content, snapshots, whole logs, credentials, account identifiers or private paths in the code, tests, fixtures, commits or this description
- [ ] I have the right to contribute this under the MIT licence, and I stand behind this pull request, including any part an agent wrote
