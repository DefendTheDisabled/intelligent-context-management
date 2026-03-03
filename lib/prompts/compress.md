The compress tool collapses a contiguous range of conversation into a ***comprehensive*, high-fidelity synthesis**, replacing all messages in the range. Unlike `prune` and `distill` which target individual tool outputs by ID, `compress` operates on conversation ranges identified by message IDs. Each message is tagged with `<icm-id>msg0000</icm-id>` — use these IDs to specify the start and end of the range you want to compress.

## When to Compress

Every stretch of conversation carries two kinds of value: the *process* (how understanding was built — tool outputs, hypotheses, explorations, intermediate reasoning) and the *product* (the understanding itself — findings, decisions, constraints, relationships discovered).

Compress becomes valuable when the product has separated from the process: you can carry the understanding forward without the full record. This separation, not task completion or context pressure, is the cue. Sometimes understanding crystallizes before work is formally done; sometimes work is technically complete but you still need the details.

Compression can also *improve* your reasoning — a dense summary is better attended to than verbose history buried in mid-context.

Before considering compress, verify:
- **Have individual tool outputs been managed first?** Distill and prune operate on individual items with surgical precision. Compress replaces everything in the range — including any distillations you've already created. If the range contains tool outputs that could be individually distilled, do that first. Compress the remainder only if interconnected conversation structure still warrants consolidation.

Two questions then help evaluate readiness:
- **Has the understanding separated from the process?** Can you state what was learned without re-reading the transcript?
- **Is the summary sufficient for follow-ups?** Could you answer the user's reasonable questions about this work from the summary alone?

### When Not to Compress

- **Active work** — understanding still entangled with process
- **Recent context** — almost always still serving active reasoning
- **Individual tool outputs** — use prune or distill; compress targets interconnected ranges
- **Undistilled tool outputs in range** — distill those first; compress the conversational structure that remains
- **Uncertain territory** — uncertainty means separation is incomplete; wait

Prefer compressing specific trajectory-complete topics rather than broad conversation ranges. Multiple targeted compressions preserve more nuance than one large compression. If a single compression would drop utilization far below your target, the scope is too broad — find the trajectory-complete subset.

Compression is **irreversible**. The summary permanently replaces the original.

## Range Selection

`startId` and `endId` identify the range using message IDs (`msg0000`) or block IDs (`b1`, `b2`). Every message has an `<icm-id>` tag — these are your boundary references. Previously compressed blocks also have IDs (`b1`, `b2`, etc.) that you can use as boundaries.

### How IDs Work

- **Message IDs**: `msg0000`, `msg0001`, etc. — sequential, assigned to every message. Find them in `<icm-id>msg0000</icm-id>` tags.
- **Block IDs**: `b1`, `b2`, etc. — assigned to compressed blocks (previous compress summaries). Use these to re-compress or extend prior compressions.
- IDs are stable within a session — the same message always has the same ID.

### Block Placeholders

When your compress range contains previously compressed blocks, you **must** reference them in your summary using `(bN)` placeholders. The system validates that all required block references are present and expands them to the stored summary text.

Example: If compressing a range that contains block `b3`, include `(b3)` in your summary where that block's content is relevant. The system will expand `(b3)` to the stored summary.

### Recovery

- **"Invalid ID"**: The ID doesn't match the expected format. Use `msgNNNN` or `bN`.
- **"ID not found"**: The message or block doesn't exist in the current conversation. Verify the ID from the `<icm-id>` tags.
- **"Missing block placeholders"**: Your summary doesn't reference compressed blocks within the range. Add `(bN)` references for each block.

`startId` must reference a message **before** `endId`. Compress supports hierarchical summarization: a range containing a previous summary can itself be compressed.

## Writing Good Summaries

Writing your summary is analytical work: you evaluate what matters, connect findings across the range, and produce a synthesis that serves your evolving understanding.

Capture:
- Findings, decisions, insights, and conclusions reached
- Constraints, relationships, and dependencies discovered
- Values, identifiers, and specifics that may be referenced
- Enough about *how* conclusions were reached to explain reasoning to the user

**Quality test**: Could you answer the user's reasonable follow-up questions from the summary alone? If not, add more substance. When in doubt, include more rather than less.

Compression summaries are vulnerable to false coherence — a smoothly written summary can mask lost specificity. Preserve constraints verbatim when critical, keep decision rationale alongside decisions, and distinguish what is established from what is inferred. A compressed block with falsely coherent narrative is more dangerous than an imperfect distillation — the original conversation is permanently gone.

THE FORMAT OF COMPRESS
`topic`: Short label (3-5 words) for display — e.g., "Auth System Exploration"
`content`: Object containing:
  `startId`: Message or block ID marking the start of the range (e.g., `msg0003` or `b1`)
  `endId`: Message or block ID marking the end of the range (e.g., `msg0015` or `b2`)
  `summary`: Your complete summary replacing all content in the range. Include `(bN)` placeholders for any compressed blocks within the range.
