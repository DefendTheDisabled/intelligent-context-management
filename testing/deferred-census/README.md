# Restart-population census for the ICM 3.x deferred-restore design (B2)
Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-08T12:32-06:00

Read-only, content-free census of the live v1 store, used by outer report `2026-11-08T12-26_report_icm3-deferred-restore-design.md` §3.3.
- `v1-restart-census.ts <days>` (Bun 1.4.2): opens `C:/ai-work/DTD/test-home/share/opencode/opencode.db` with `{ readonly: true, create: false }`. SQL returns only ids, counts and the enum values `$.tool`/`$.state.status` (computed by `json_extract` inside SQLite). Sidecars under `storage/plugin/icm/` are parsed in process memory for array lengths only. Only aggregate counts are printed.
- `census-14d.txt`: a re-run at 2026-11-08T18:28Z, after the report's run (18:22Z). The live store moved by three small sessions; the ≥1K class and conclusion are unchanged (0 of 38 cheap).
- "applied" = sidecar `graph.records > 0` or at least one completed `execute-management`; "cheap" = sidecar present, not applied, no live withholding (the B2 empty-AP class proxy).
