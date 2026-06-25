The compress tool collapses a contiguous range of conversation into a ***comprehensive*, high-fidelity synthesis**, replacing all messages in the range. Unlike `prune` and `extract-distill` which target individual tool outputs by compound ref, `compress` operates on conversation ranges identified by message IDs. Each message is tagged with `<icm-id>msg0000</icm-id>` — use these IDs to specify the start and end of the range you want to compress.

## When to Compress

Every stretch of conversation carries two kinds of value: the *process* (how understanding was built — tool outputs, hypotheses, explorations, intermediate reasoning) and the *product* (the understanding itself — findings, decisions, constraints, relationships discovered).

Compress becomes valuable when the product has separated from the process: you can carry the understanding forward without the full record. This separation, not task completion or context pressure, is the cue. Sometimes understanding crystallizes before work is formally done; sometimes work is technically complete but you still need the details.

Compression can also *improve* your reasoning — a dense summary is better attended to than verbose history buried in mid-context.

Compress is valuable for any range — from a single message to an extended sequence — where
the understanding has separated from the process and can be consolidated into a forward-serving
summary. Extract-distill preserves specific content verbatim from individual tool outputs;
compress synthesizes everything in the range. Use extract-distill when you need precision
retention; use compress when you need consolidation.

**Protected anchors pass through — compress consolidates the process around them.** A trajectory-complete delegation-heavy or anchor-rich range consolidates cleanly: the protected task returns (and any outputs you name with `preserve`) stay in place as anchors while the eligible surrounding process — your own reasoning, your assistant text, and the non-protected tool outputs that carried the work — consolidates into your summary. The value is coherence around the preserved product. Ask "what process can I consolidate around these anchors?"

Before considering compress, verify:
- **Have individual tool outputs been managed first?** Extract-distill and prune operate on individual items with surgical precision. Compress replaces everything in the range — including any extract-distill outputs you've already created. If the range contains tool outputs that could be individually managed via extract-distill, do that first.

Two questions then help evaluate readiness:
- **Has the understanding separated from the process?** Can you state what was learned without re-reading the transcript?
- **Is the summary sufficient for follow-ups?** Could you answer the user's reasonable questions about this work from the summary alone?

### When Not to Compress

- **Active work** — understanding still entangled with process
- **Recent context** — almost always still serving active reasoning
- **Individual tool outputs** — use prune or extract-distill; compress targets conversation ranges
- **Conservation hierarchy** — if individual outputs in the range would benefit from precision retention, extract-distill them; compress is for consolidation, not a substitute for precision management
- **Uncertain territory** — uncertainty means separation is incomplete; wait

Prefer compressing specific trajectory-complete topics rather than broad conversation ranges. Multiple targeted compressions preserve more nuance than one large compression. A range that begins early in context re-processes everything after it when compressed; when value is comparable, a more recent range rebuilds less.

Compression is **irreversible**. The summary permanently replaces the original.

## Range Selection

`startId` and `endId` identify the range using message IDs (`msg0000`) or block IDs (`b1`, `b2`). Every message has an `<icm-id>` tag — these are your boundary references. Previously compressed blocks also have IDs (`b1`, `b2`, etc.) that you can use as boundaries.

Single-message ranges are valid — `startId` and `endId` can reference the same message.
Task returns within any compress range are preserved by default (`compress.protectedTools`) — they pass through in place as anchors while the eligible surrounding messages consolidate into your summary. This is why a trajectory-complete delegation-heavy range can be compressed without promoting anything. Promote a return with `icm promote` when you want to manage the return itself — to fold it into the synthesis, or to extract-distill a verbose return down to its load-bearing part.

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

`startId` must reference a message **at or before** `endId`. Compress supports hierarchical summarization: a range containing a previous summary can itself be compressed.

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
  `preserve`: Optional array of compound refs (e.g., `["msg0005-01NFqK"]`). Tool outputs
  matching these refs survive alongside the summary in their containing messages. Adds to
  automatic protection — task returns always pass through as anchors regardless. Use when a range is
  trajectory-complete but contains specific outputs worth retaining.

To preserve specific tool outputs within a range, include their compound refs in the
`preserve` parameter. Preserved outputs stay in context alongside the summary — the range is
compressed around them.
