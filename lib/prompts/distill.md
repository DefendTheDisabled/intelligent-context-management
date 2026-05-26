Use this tool to distill tool outputs into concentrated knowledge, replacing the originals with your distillation. Preserves signal while freeing space.

## The Manageable List

A `<manageable-items>` list surfaces in context showing outputs eligible for distillation. Each line reads `ID: tool, parameter (~tokens)`. Reference outputs by their numeric ID — these are your only valid targets.

## When Distill Fits

`distill` is your **primary instrument** for context management — transforming raw tool outputs into a high-fidelity extraction, replacing the originals with concentrated knowledge. Most management needs are met here; reach for other tools only when distillation is insufficient for the structure you need to manage.

Not every output warrants distillation. If the output contains no information worth extracting — build confirmations, commit hashes, glob results listing file paths, "no changes" notes — use `prune` instead. Distillation is for preserving signal; when there's no signal, prune directly.

Previously distilled content should generally be kept as-is or pruned if no longer relevant — not re-distilled. Each distillation pass loses specificity. If an item is already a distillation and still relevant, preserve it. If it's no longer relevant, prune it. Exception: if the original source is still in context and the prior distillation was clearly inadequate, a fresh distillation from the original is preferable to re-distilling the distillation.

Use `distill` when raw tool outputs contain valuable information that you've absorbed and can concentrate:
- **Synthesis point**: You've gathered what you need and can distill the signal
- **Signal in noise**: Verbose content contains valuable specifics buried in scaffolding
- **Evidence preservation**: You need to retain facts, relationships, or constraints while releasing surrounding material

## When to Keep Raw Instead

- **Precision needed**: If you'll edit the file, grep for exact strings, or need line-accurate references, keep the original
- **Uncertain**: If you might need to re-examine the raw output, defer — distillation is irreversible
- **Active work**: If the output feeds work still in progress, keep it intact

## Distillation Quality

**What to preserve**: Specific facts and values, relationships between concepts, constraints and requirements, key findings, anything needed to reconstruct reasoning.

**What to release**: Formatting scaffolding, redundant restatements, intermediate dead-end exploration, verbose explanations where the core point is captured.

**Quality test**: Could you reconstruct the reasoning that led to your conclusions from this distillation? If not, add more substance.

Distillation is particularly vulnerable to summary drift — each pass can smooth away the specificity that makes context actionable. Preserve epistemic integrity:
- **Constraints and invariants**: Preserve verbatim when critical — "API rate limit is 100 req/s with exponential backoff" not "API has rate limiting"
- **Decision rationale**: Keep the "why" alongside the "what" — decisions without rationale become unjustifiable axioms
- **Uncertainty markers**: Distinguish what is established from what is inferred from what is assumed. Preserve disconfirming evidence — "what would change course?"
- **Provenance**: Note which sources underpin claims when the claim would be unverifiable without them

Distillation is refinement, not mere compression. The distillation itself may surface connections not visible in the raw form. Each distillation should be a complete technical substitute — faithful enough that re-fetching the original would yield no additional value.

Batch for impact — distill several outputs together rather than one at a time.
