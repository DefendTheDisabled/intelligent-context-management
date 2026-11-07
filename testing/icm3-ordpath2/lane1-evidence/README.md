# icm3-ordpath (lane 1) timing evidence, archived before its venue root is disposed of
Author: Partner-Opus 2026-11-07T01:52-06:00

This archive holds the evidence that the ordpath build report cites, so that root can be deleted. The report is `Artifacts_Agents/relay-files/2026-11-06T14-53_report_icm3-ordpath-build.md` (outer 5a767500), §7 "Evidence". The root is `C:\ai-work\testing\_test-runs\icm3-a4-ordpath`. The director directed its disposal at the end of the ordpath2 lane, once its cited evidence is in Git.

`ordpath-lane1-evidence-2026-11-06.zip`: 1,909,287 bytes, SHA-256 `08DADA2340B7CAD4F03C7CC3D0C779A9DEF92A2EB5DF6C2ACE00407F9FF76212`. It holds 53 files (16,076,875 bytes). An extract was compared file by file (SHA-256) with the staged copy: no differences.

## The report's citations and where they are in the zip
| Cited in report §7 | In the zip |
|---|---|
| results `result-conc-o1-pw-noop-measure-noop-f7761adc44df.json`, `result-conc-o1-pw-icm-measure-icm-d0850f0117c2.json`, `result-conc-o1base-pw-icm-measure-icm-19fcba5d6bbe.json` | top level, unchanged |
| ledgers `results\conc-o1.ndjson`, `conc-o1base.ndjson` | `results\` |
| per-run stdout/stderr and receipts in `results\` | `results\` (also the `launch-*` logs) and `receipts\` |
| packets `packet` (tip 0dc47c3d) and `packet-430b681f` (base) | `packets\<name>\A4-PACKET.json` and `server.js`. `server.js` SHA-256 is `5d9d02e7…d2e1` (tip) and `f9222dae…2a05` (base), as the report states. |
| kept-root check | `kept-root-before.json` (top level) |
| harness "cost-fix 58188625, adapted only for root and owner" | `harness\` (the adapted copy that ran) |
| owner marker | `test-root-owner.json` |

Also included: the three `progress-*.log` files.

## Not kept, and why
- **The Core install** (`core\`, 2.8 GB): a `git archive` of b31af261c7 plus Bun 1.4.2's install. Rebuild it with the harness's `prepare-venue.ps1 -Part core`.
- **Each packet's `node_modules`, licenses and assets:** rebuild them with `build-packet.mjs` from ICM commit 0dc47c3d or 430b681f.
- **The Bun cache** (`cache\`, 2.4 GB).
- **The per-run XDG roots** (`xdg-conc-o1-pw-icm`, `xdg-conc-o1base-pw-icm`, about 3.7 GB each; `xdg-conc-o1-pw-noop`, 12 MB). They hold ICM context snapshots and debug logs from synthetic sessions. The report does not cite them.

The run databases were copies of the kept `p50.db` and were deleted after each run. The kept root `C:\ai-work\testing\_test-runs\icm3-a4-main` was only read.
