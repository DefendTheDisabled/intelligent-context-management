<!-- Edited by: Partner-Opus 2026-09-23T10:20-05:00 — CP-ctx-062: description reduced to its definition and composition; shared guidance called by name -->
`extract-distill` stages replacement of a tool output's content or asynchronous Task-return region with managed content marked `[extract-distill output]`.

- **Extraction** copies selected source spans verbatim.
- **Distillation** is a relevance-filtered summary.

A distillation stands in for its source for the work ahead: it carries the source information that work needs, not only the conclusions already drawn.

## Composition

- **Extract only:** selected spans are retained; the rest is discarded.
- **Distill only:** the entire target is replaced by the summary.
- **Both:** selected spans are retained and the remainder is summarized.

**Context Optimization** governs material selection; **Summary quality** governs authored distillation.
