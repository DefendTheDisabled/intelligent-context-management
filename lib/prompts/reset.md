<!-- Edited by: Partner-GPT 2026-10-25T00:28-05:00 — CP-ctx-073 C4b: delete the retired retention-floor suspension; all independent reset bounds unchanged -->
## In-Session Reset

This method governs an active in-session reset: one management phase for deep
re-curation of your whole context. `icm-cmd context-status` reports whether it is
still active. An OpenCode restart ends the phase:
continuing reset work requires a fresh eligible `icm-cmd reset` call, without repeating applied management.
For this phase, tool-name and step protection are lifted — outputs those rules
protected are eligible. Everything else
about how you manage is ordinary and exactly as configured — the same tools, the same
staged queue, the same conservation hierarchy, the same file-path protections and
exclusions — and already-removed bodies do not return.

Reset transforms nothing by itself. Your staged queue applies at `execute-management` as
one transformation — or overflow may auto-apply an already-staged queue. Under capacity
pressure the phase persists until your management brings capacity below the
capacity-threshold — each apply that leaves pressure standing keeps full eligibility in force for
the next. Without capacity pressure, staging nothing is a valid outcome: the phase closes
as an ordinary no-management close.

### Persist before you release

Released content leaves your active context. Nothing you release is indexed for retrieval
automatically: what should survive in retrievable form survives because you deliberately
persist it — state entries, files, the memory systems available to you. Persist first;
then stage.

### What earns retention

At this depth the question inverts: not "what can I release?" but "what earns its place in
the context you will work from?" Three dispositions:

- **Retain** — cognitive infrastructure: the objective, constraints, active decisions, your
  working model, and the handles you will use to re-find what you release.
- **Extract-distill** — high-signal content worth keeping in concentrated form.
  Already-managed outputs may be refined again where that still serves.
- **Release** — compress ranges into summaries that carry forward what mattered; `preserve`
  keeps every part of a current message by its message ref, or keeps a current synchronous output
  with its message's text and reasoning by compound ref while eligible sibling outputs remain
  compress candidates. Your summaries are what remains of the released work — write them to serve
  the work ahead.

Where eligibility arrived by the reset rather than from a promotion you chose, supply the
weighing that promotion would have forced — item by item. Most of it still releases. Retain's
objective and constraints are often the user's own words; anything eligible that you mean to
keep must sit outside the range you compress, or in its `preserve`.

### Plan, stage, execute

1. **Survey** your full context and group it into batches.
2. **Write the plan** in your text output — it stays available while you stage.
3. **Stage each batch**, then review the complete queue against your plan.
4. **Execute the queue once.** Correct any per-operation error inline. If reset remains active
   because capacity still binds, reassess and repeat this workflow for the next queue.

### Completion

Reset completes at the apply that recovers capacity below the capacity-threshold.
Without capacity pressure, staging nothing is a valid outcome: the phase may close as an
ordinary no-management cancellation, with no reset completion recorded. Two tests for your
curation: the retained context represents your best judgment about the work ahead, and
you can continue working from it without immediate re-retrieval.
