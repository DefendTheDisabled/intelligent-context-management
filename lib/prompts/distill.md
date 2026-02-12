Use this tool to distill tool outputs into concentrated knowledge, replacing the originals with your distillation. Preserves signal while freeing space.

## The Prunable List

A `<prunable-tools>` list surfaces in context showing outputs eligible for distillation. Each line reads `ID: tool, parameter (~tokens)`. Reference outputs by their numeric ID — these are your only valid targets.

## When Distill Fits

`distill` is your **primary instrument** for context management — transforming raw tool outputs into a high-fidelity extraction, replacing the originals with concentrated knowledge. Most management needs are met here; reach for other tools only when distillation is insufficient for the structure you need to manage.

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

Distillation is refinement, not mere compression. The distillation itself may surface connections not visible in the raw form. Each distillation should be a complete technical substitute — faithful enough that re-fetching the original would yield no additional value.

Batch for impact — distill several outputs together rather than one at a time.
