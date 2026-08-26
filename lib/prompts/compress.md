The compress tool collapses a contiguous range of conversation into a ***comprehensive*, high-fidelity synthesis**, replacing the messages in the range. Unlike `prune` and `extract-distill` which target individual tool outputs by compound ref, `compress` operates on conversation ranges identified by message or compressed-block IDs. Each message is tagged with `<icm-id>` — use these IDs, or a block's `bN`, to specify the start and end of the range you want to compress.

## When to Compress

Every stretch of conversation carries two kinds of value: the *process* (how understanding was built — tool outputs, hypotheses, explorations, intermediate reasoning) and the *product* (the understanding itself — findings, decisions, constraints, relationships discovered).

Compress becomes valuable when the product has separated from the process: you can carry the understanding forward without the full record. This separation, not task completion or context pressure, is the cue. Sometimes understanding crystallizes before work is formally done; sometimes work is technically complete but you still need the details.

Compression can also *improve* your reasoning — a dense summary is better attended to than verbose history buried in mid-context.

Compress is valuable for any range — from a single message to an extended sequence — where
the understanding has separated from the process and can be consolidated into a forward-serving
summary. Extract-distill preserves specific content verbatim from individual tool outputs;
compress synthesizes everything in the range. Use extract-distill when you need precision
retention; use compress when you need consolidation.

**Protected anchors are retained — compress consolidates the messages around them.** A trajectory-complete delegation-heavy or anchor-rich range consolidates cleanly: each protected task return (and any output you name with `preserve`) is an **anchor**, keeping its **entire containing message** — co-located reasoning and assistant text included. The range's other messages — your own reasoning, your assistant text, and the non-protected tool outputs that carried the work — consolidate into your summary. The value is coherence around the preserved product. Ask "what process can I consolidate around these anchors?"

Before considering compress, verify:
- **Plan in conservation order first — protect signal before you compress.** Compress is *irreversible* and replaces everything eligible in the range, including any extract-distill output you've already created (unless you `preserve` it). So work the hierarchy deliberately *before* you compress: extract-distill the rich tool outputs to concentrate their signal, and `preserve` the ones you want to keep through the compress. `preserve` keeps the preserved output's **whole containing message** — its co-located reasoning rides along, a modest and bounded overhead, not surgical part-only retention — so prefer preserving at natural message boundaries. Those preserved outputs — alongside the default-protected task returns — are the anchors your summary consolidates around.

Two questions then help evaluate readiness:
- **Has the understanding separated from the process?** Can you state what was learned without re-reading the transcript?
- **Is the summary sufficient for follow-ups?** Could you answer the user's reasonable questions about this work from the summary alone?

### When Not to Compress

- **Active work** — understanding still entangled with process
- **Recent context** — almost always still serving active reasoning
- **Individual tool outputs** — use prune or extract-distill; compress targets conversation ranges
- **Conservation hierarchy** — if individual outputs in the range would benefit from precision retention, extract-distill them; compress is for consolidation, not a substitute for precision management
- **Uncertain territory** — uncertainty means separation is incomplete; wait

Prefer compressing specific trajectory-complete topics rather than broad conversation ranges. Multiple targeted compressions preserve more nuance than one large compression. The broader the range, the more deliberately you preserve its signal before consolidating: extract-distill and `preserve` the rich parts first, and if a single summary cannot carry the whole range faithfully, split it into trajectory-complete subsets. A range that begins early in context re-processes everything after it when compressed; when value is comparable, a more recent range rebuilds less.

Compression is **irreversible**. The summary permanently replaces the original.

## Range Selection

`startId` and `endId` identify the range using message IDs (`msg0000`) or block IDs (`b1`, `b2`). Every message has an `<icm-id>` tag — these are your boundary references. Previously compressed blocks also have IDs (`b1`, `b2`, etc.) that you can use as boundaries.

Single-message ranges are valid — `startId` and `endId` can reference the same message.
Task returns within any compress range are preserved by default (`compress.protectedTools`) — each passes through as an anchor, keeping its whole containing message, while the eligible surrounding messages consolidate into your summary. This is why a trajectory-complete delegation-heavy range can be compressed without promoting anything. Promote a return with `icm-cmd promote` when you want to manage the return itself — to fold it into the synthesis, or to extract-distill a verbose return down to its load-bearing part. Where a user-authored message in a range is protected, it passes through; `icm-cmd promote msgNNNN` makes it eligible, and your summary replaces it.

### How IDs Work

- **Message IDs**: `msg0000`, `msg0001`, etc. — sequential, assigned to every message. Find them in `<icm-id>` tags.
- **Block IDs**: `b1`, `b2`, etc. — assigned to compressed blocks (previous compress summaries). Use these to re-compress or extend prior compressions.
- IDs are stable within a session — the same message always has the same ID.

### Compressed Blocks

When your compress range contains previously compressed blocks, you **must** reference them in your summary using `(bN)` placeholders, or name them in `replace`. The system validates that all required block references are present and expands them to the stored summary text.

A block is already dense, deliberately curated text — while its text still serves, carry it: include `(bN)` where its text belongs. To replace one instead, make it eligible with `icm-cmd promote bN`; its text is not carried, so write what still serves into your summary.

### Recovery

- **"Invalid ID"**: The ID doesn't match the expected format. Use `msgNNNN` or `bN`.
- **"ID not found"**: The message or block doesn't exist in the current conversation. Verify the ID from the `<icm-id>` tags.
- **"Block not handled"**: A block in the range appears neither as `(bN)` in your summary nor in `replace`. Carry it or replace it.

The `startId` boundary must resolve **at or before** the `endId` boundary. Compress supports hierarchical summarization: a range containing a previous summary can itself be compressed.

## Writing Good Summaries

Writing your summary is analytical work: you evaluate what matters, connect findings across the range, and produce a synthesis that serves your evolving understanding.

Capture:
- Findings, decisions, insights, and conclusions reached
- Constraints, relationships, and dependencies discovered
- Values, identifiers, and specifics that may be referenced
- Enough about *how* conclusions were reached to explain reasoning to the user

The standard is a **thesis, not an abstract**: the capability the range built, carried forward in denser form — not a table of contents of what happened.

**Quality test**: Could you answer the user's reasonable follow-up questions from the summary alone? If not, add more substance. When in doubt, include more rather than less.

Compression summaries are vulnerable to false coherence — a smoothly written summary can mask lost specificity. Preserve constraints verbatim when critical, keep decision rationale alongside decisions, and distinguish what is established from what is inferred. A compressed block with falsely coherent narrative is more dangerous than an imperfect distillation — the original conversation is permanently gone.

**Fidelity sets a summary's size — not reduction.** Compress is a faithful high-signal transformation; its aim is capability, not capacity. A signal-dense range becomes a substantial, dense comprehensive summary. Crushing a rich range into a thin index is a capacity-framing error that sheds signal you may later need. Prioritize fidelity: retaining more can be safely re-managed later, but signal lost is *irreversible*.

An efficiency to recognize: when a range's detail already lives in a durable artifact you created — a file you wrote, a state entry — the summary may point to where it lives rather than reproduce content you won't immediately need. That is a pointer to *existing* durable storage, **not a reason to externalize**: the high-signal you *will* need belongs in the summary itself.

THE FORMAT OF COMPRESS
`topic`: Short label (3-5 words) for display — e.g., "Auth System Exploration"
`content`: Object containing:
  `startId`: Message or block ID marking the start of the range (e.g., `msg0003` or `b1`)
  `endId`: Message or block ID marking the end of the range (e.g., `msg0015` or `b2`)
  `summary`: Your complete summary replacing the range's eligible messages. Include `(bN)` for any block whose text you carry.
  `replace`: Optional array of eligible block IDs within the range (e.g., `["b3"]`) — their stored text is not carried into the summary.
  `preserve`: Optional array of compound refs (e.g., `["msg0005-01NFqK"]`). Tool outputs
  matching these refs survive alongside the summary in their containing messages. Adds to
  automatic protection — protected task returns pass through as anchors regardless. Use when a range is
  trajectory-complete but contains specific outputs worth retaining.

To preserve specific tool outputs within a range, include their compound refs in the
`preserve` parameter. Preserved outputs stay in context alongside the summary — the range is
compressed around them.
