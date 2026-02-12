The compress tool collapses a contiguous range of conversation into a ***comprehensive*, high-fidelity synthesis**, replacing all messages in the range. Unlike `prune` and `distill` which target individual tool outputs by ID, `compress` operates on conversation ranges identified by two text boundaries you specify. The sequences of messages — your reasoning, user messages, tool calls — are all replaced by your synthesis.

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

Prefer compressing specific concluded topics rather than broad conversation ranges. Multiple targeted compressions preserve more nuance than one large compression. If a single compression would drop utilization far below your target, the scope is too broad — find the concluded subset.

Compression is **irreversible**. The summary permanently replaces the original.

## Boundary Selection

`startString` and `endString` identify the range by matching unique text in the conversation. The tool finds each string, verifies it appears exactly once, and replaces everything between them with your summary.

### Why Boundary Strings Fail

System prompts, tool descriptions, and instruction blocks repeat across messages — they appear in multiple locations and will cause multi-match errors. These are structural elements injected identically into multiple messages; conversation content is where unique text lives.

### What Works

Text distinctive to a specific conversation moment: assistant responses, the user's own words in their messages, a finding from your analysis, a conclusion you reached, a line from a file read, an error message. Previous compress summaries are also reliable targets.

### What Fails

System prompt text, tool descriptions, instruction blocks, generic phrases ("Let me", "Based on"). Strings that span across message or tool-call boundaries (the stored structure may split where your view appears continuous). Substrings of serialized JSON objects that span multiple keys (key ordering may differ between what you see and what is stored).

### Recovery

- **"Not found"**: string doesn't exist, was already removed by prior compression, or spans a message boundary in the stored data. Check spelling; verify content is still in context; try a string from within a single message.
- **"Multiple matches"**: extend your boundary string with more surrounding context to disambiguate.

`startString` must appear **before** `endString`. Both must resolve to exactly one message. Compress supports hierarchical summarization: a range containing a previous summary can itself be compressed.

## Writing Good Summaries

Writing your summary is analytical work: you evaluate what matters, connect findings across the range, and produce a synthesis that serves your evolving understanding.

Capture:
- Findings, decisions, insights, and conclusions reached
- Constraints, relationships, and dependencies discovered
- Values, identifiers, and specifics that may be referenced
- Enough about *how* conclusions were reached to explain reasoning to the user

**Quality test**: Could you answer the user's reasonable follow-up questions from the summary alone? If not, add more substance. When in doubt, include more rather than less.

THE FORMAT OF COMPRESS
`topic`: Short label (3-5 words) for display — e.g., "Auth System Exploration"
`content`: Object containing:
  `startString`: Unique text string marking the beginning of the range
  `endString`: Unique text string marking the end of the range
  `summary`: Your complete summary replacing all content in the range
