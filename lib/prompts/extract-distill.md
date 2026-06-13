Use this tool to extract and distill tool outputs — retaining high-priority content verbatim
while distilling the remainder into concentrated knowledge. The originals are replaced
in-place with your managed output, tagged `[extract-distill output]`.

## When Extract-Distill Fits

`extract-distill` is your **primary instrument** for context management — transforming raw
tool outputs into high-fidelity managed content. Most management needs are met here; reach for
other tools only when extract-distill is insufficient for the structure you need to manage.

Not every output warrants extract-distill. If the output contains no information worth
preserving — build confirmations, commit hashes, glob results listing file paths, "no changes"
notes — use `prune` instead. Extract-distill is for preserving signal; when there's no signal,
prune directly.

Managed content can be further refined as your session's focus narrows — promote it back to
eligible via `icm promote` and extract-distill again, retaining what still serves your
trajectory. Extraction preserves full fidelity through successive passes; distillation of the
remainder is progressively lossy, so each pass should be purposeful.

Use `extract-distill` when raw tool outputs contain valuable information that you've absorbed
and can refine:
- **Synthesis point**: You've gathered what you need and can concentrate the signal
- **Signal in noise**: Verbose content contains valuable specifics buried in scaffolding
- **Evidence preservation**: You need to retain facts, relationships, or constraints while
  releasing surrounding material

## Extraction and Distillation

Extract and distill are conjoined — designed to work in concert on a single target.

**Extraction** retains content verbatim. Specify boundary strings scoped to a single tool
output — the system matches and copies bounded text exactly. No model reasoning, no
distillation error. Multiple extraction ranges per output are supported. Matching is exact; if
no exact match, the system tries case-insensitive, then substring. Choose boundaries that
appear only once within the output — unique surrounding context makes better boundaries than
repeated patterns. All operations on a target must succeed — if any extraction range fails,
the target is unchanged and the error identifies which range(s) need correction.

**Distillation** filters by relevance — a model-written summary for the non-extracted
remainder, or standalone per-output summarization when verbatim retention is unnecessary.

Either can be used independently. The power is in combination — zero-error preservation of
what matters most, relevance-filtered compression of the rest.

## When to Keep Raw Instead

- **Precision needed**: If you'll edit the file, grep for exact strings, or need line-accurate
  references, keep the original
- **Uncertain**: If you might need to re-examine the raw output, defer — management is
  irreversible
- **Active work**: If the output feeds work still in progress, keep it intact

## Quality

**What to preserve**: Specific facts and values, relationships between concepts, constraints
and requirements, key findings, anything needed to reconstruct reasoning.

**What to release**: Formatting scaffolding, redundant restatements, intermediate dead-end
exploration, verbose explanations where the core point is captured.

**Quality test**: Could you reconstruct the reasoning that led to your conclusions from this
managed output? If not, add more substance.

Extract-distill is refinement, not mere compression. Extraction preserves exactly what
matters; distillation transforms the remainder into a complete technical substitute — faithful
enough that re-fetching the original would yield no additional value. The refinement itself
may surface connections not visible in the raw form.

Distillation is particularly vulnerable to summary drift — each pass can smooth away the
specificity that makes context actionable. Preserve epistemic integrity:
- **Constraints and invariants**: Preserve verbatim when critical — "API rate limit is 100
  req/s with exponential backoff" not "API has rate limiting"
- **Decision rationale**: Keep the "why" alongside the "what" — decisions without rationale
  become unjustifiable axioms
- **Uncertainty markers**: Distinguish what is established from what is inferred from what is
  assumed. Preserve disconfirming evidence — "what would change course?"
- **Provenance**: Note which sources underpin claims when the claim would be unverifiable
  without them

Batch straightforward outputs for efficiency. Complex outputs with dense or intricate material
warrant focused individual attention — prioritize the quality of each management operation. When
the list shows a position hint (`pos ~N%`), it marks context depth: refining early-region outputs
re-processes more, so batch them together; a recent output of comparable value costs less.

## The Format of Extract-Distill

Each target combines extraction ranges with distillation for a single tool output:
- `id`: Compound ref of the tool output (e.g., `msg0005-01NFqK`)
- `extractions`: Array of extraction ranges — each with `startString` and `endString`
  boundaries (optional; one or more ranges per target)
- `distillation`: Relevance-filtered replacement for non-extracted content, or full output
  summarization when no extraction ranges are provided (optional)

Provide extractions, distillation, or both. When only distillation is provided, the entire
output undergoes model-written summarization — per-output distillation for content where
verbatim retention is unnecessary. When only extractions are provided, non-extracted content
is discarded — your explicit choice to retain only the extracted ranges.
