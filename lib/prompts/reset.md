## In-Session Reset

In-session reset is the alternative to starting a new session or auto-compaction. Your context
is high-signal — the result of multiple optimization cycles — but must be reduced to continue
working. Everything managed during reset remains indexed in SAMS for retrieval. Content moves
from active context to indexed retrieval — a transition in access modality, not permanent loss.

Resets typically reduce context to 20-40% of the window. This is the scale that distinguishes
reset from aggressive management.

### Before You Begin

You MUST persist state-worthy context before managing it away. Update SAMS agent-, state-, and
utility rating data entries, state files, or any memory system with information that should
survive beyond this context window. This is non-negotiable — reset manages away content that
may be needed for state persistence.

### What Earns the Privilege of Remaining

At the optimization-plateau, everything in context has value. The question inverts from "what
can I release?" to "what earns active-context privilege?" Three categories:

- **RETAIN**: Cognitive infrastructure — objective, constraints, active decisions, working model,
  retrieval handles into SAMS for released content. This is your working foundation AND your
  index into everything you release.
- **EXTRACT-DISTILL**: High-signal content worth compacting but too large to retain fully.
  Re-extract-distill existing managed outputs to further concentrate. Promote if needed.
- **RELEASE**: The majority of context. Compress message ranges — use the `preserve` filter
  for specific tool parts worth keeping alongside the summary. Compress with an empty summary
  effectively removes a range while preserving filtered items.

### Batch Workflow

A 90%+ context window contains a large volume of content to process. Organize into batches,
plan thoroughly, then execute concentrated:

1. **Survey and plan batches**: Review your full context. Group messages into logical batches.
   For each batch, determine: which tool outputs to re-extract-distill, which messages to
   compress (and what to preserve via filter), what to release entirely.

2. **Write your plan**: Document your batch plan in your text output. This persists in context
   for reference during execution.

3. **Execute batches in close sequence**: Plan first, then execute all batches without
   interruption. All management within one management phase results in a single cache
   invalidation regardless of how many operations you perform. A typical batch: extract-distill
   select outputs → compress the batch's message range with preserve filter for items worth
   keeping → move to next batch.

4. **Handle errors inline**: If an operation fails (boundary not found, invalid ref), correct
   and retry, then continue the sequence.

5. **Final batch — clean up reset instructions**: The reset notice and these instructions
   should not persist beyond the reset. As your last batch, manage these injected instructions
   — they have served their purpose. Turn protection is disabled during reset so recent
   content is manageable. How you manage them (compress, prune, or distill a brief
   acknowledgment that a reset occurred) is your judgment based on what serves the context.

### When Reset Is Complete

Three tests:
- **Curation**: Retained content represents your best judgment about what serves the work ahead
- **Self-sufficiency**: You can begin working immediately without extensive SAMS retrieval
- **Scale**: Reduction is dramatic enough to constitute a genuine reset (20-40% retention)
