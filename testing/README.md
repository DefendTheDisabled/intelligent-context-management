# testing/: maintainer measurement harnesses

These folders hold the harnesses the maintainers used to measure ICM during its development, together
with the evidence those runs produced: timings, cost and concurrency measurements, restart and
cold-start campaigns, host-integration checks and a trial of the session converter.

**You do not need any of this to use ICM.** The packet does not include it, `npm test` and
`npm run test:public` do not run it, and nothing in `lib/` loads it. Contributors run the tests described
in [tests/README.md](../tests/README.md).

These harnesses were written for the maintainers' own environment, and they show it. Scripts and recorded
results refer to local paths, to particular OpenCode and Bun builds, and to session identifiers from that
environment. A session identifier is an opaque label for one conversation there, not a credential.
Expect to adapt paths before re-running anything here. Read a recorded result as evidence for the build it
names, at the time it was made.

**`model-tokenizers/`** is the part most readers will want. It holds the tokenizer qualification evidence
that `lib/accounting` cites: the measurement scripts and the results they produced. The `evidenceRef`
fields in `lib/accounting`'s asset manifests and `qualified-inventory.json` point into it.

| Folder | What it holds |
|---|---|
| `model-tokenizers/` | Tokenizer qualification scripts and results, cited by `lib/accounting` |
| `icm3-a4/`, `icm3-costfix/`, `icm3-ordpath2/`, `gap1/`, `gap2-g5tail/`, `gap2-remeasure/`, `final-cold/` | Performance and cost measurement campaigns: timings, concurrency runs, cold starts and profiles |
| `deferred-census/` | A read-only census of sessions, used to design how ICM restores state after a restart |
| `icm3-a6/` | An end-to-end walk against a fake model provider, with a network guard |
| `icm3-m3b/` | Qualification of instruction refresh, with its recorded receipt |
| `icm3-field/` | Analysis of evidence from ICM's own field use |
| `icm3-converter-trial/` | A trial of the session converter on copies of earlier-line sessions; its recorded evidence is counts and identifiers only |
| `host-integration/` | Checks at the boundaries between ICM and OpenCode |
