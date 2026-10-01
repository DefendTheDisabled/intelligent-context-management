#!/usr/bin/env npx tsx

import { renderSystemPrompt, type ToolFlags } from "../lib/prompts/index.js"
import { wrapCooldownMessage } from "../lib/messages/inject.js"
import { renderTopology, type TopologyInput } from "../lib/messages/topology-surface.js"

const args = process.argv.slice(2)

const flags: ToolFlags = {
    distill: args.includes("-d") || args.includes("--distill"),
    compress: args.includes("-c") || args.includes("--compress"),
    prune: args.includes("-p") || args.includes("--prune"),
}

// Default to all enabled if none specified
if (!flags.prune && !flags.distill && !flags.compress) {
    flags.prune = true
    flags.distill = true
    flags.compress = true
}

const showSystem = args.includes("--system")
const showTopology = args.includes("--context-topology")
// CP-ctx-047 step 6 retired `<manageable-outputs>`. The old flag is kept as a DEPRECATED ALIAS so
// an existing invocation still prints something useful, but it never renders the retired list.
const usedDeprecatedAlias = args.includes("--manageable-list")
const showCooldown = args.includes("--cooldown")
const showHelp = args.includes("--help") || args.includes("-h")

if (showHelp || (!showSystem && !showTopology && !usedDeprecatedAlias && !showCooldown)) {
    console.log(`
Usage: bun run icm [TYPE] [-d] [-c] [-p]

Types:
  --system             System prompt
  --context-topology   Example <context-topology> block (mock data)
  --cooldown           Cooldown message after management

Deprecated:
  --manageable-list    Alias for --context-topology; the manageable-outputs list is retired

Tool flags (for --system):
  -d, --distill       Enable distill tool
  -c, --compress      Enable compress tool
  -p, --prune         Enable prune tool

If no tool flags specified, all are enabled.

Examples:
  bun run icm --system -d -c -p      # System prompt with all tools
  bun run icm --system -p            # System prompt with prune only
  bun run icm --context-topology     # Example topology block
`)
    process.exit(0)
}

const header = (title: string) => {
    console.log()
    console.log("─".repeat(60))
    console.log(title)
    console.log("─".repeat(60))
}

if (showSystem) {
    const enabled = [
        flags.distill && "distill",
        flags.compress && "compress",
        flags.prune && "prune",
    ]
        .filter(Boolean)
        .join(", ")
    header(`SYSTEM PROMPT (tools: ${enabled})`)
    console.log(renderSystemPrompt(flags))
}

if (showTopology || usedDeprecatedAlias) {
    if (usedDeprecatedAlias) {
        console.log("--manageable-list is deprecated; use --context-topology.")
    }
    // An explicit mock DTO. This utility is a FORMAT PREVIEW: it performs no host read, no sidecar
    // read and no live observation, so nothing here is session data.
    const cell = (tokens: number) => ({ kind: "count", tokens }) as const
    const mock: TopologyInput = {
        bands: [
            { user: cell(1700), assistant: cell(600), reasoning: cell(1900), tools: cell(18400), regions: { kind: "zero" }, blocks: cell(1900), managed: cell(12300), bodyProtected: cell(3100) },
            { user: cell(700), assistant: cell(300), reasoning: cell(2100), tools: cell(9600), regions: cell(2400), blocks: { kind: "zero" }, managed: cell(4100), bodyProtected: cell(2400) },
            { user: cell(1200), assistant: cell(900), reasoning: cell(3700), tools: cell(14200), regions: { kind: "zero" }, blocks: { kind: "zero" }, managed: { kind: "zero" }, bodyProtected: cell(900) },
            { user: cell(800), assistant: cell(400), reasoning: cell(1500), tools: cell(7300), regions: cell(5100), blocks: { kind: "zero" }, managed: { kind: "zero" }, bodyProtected: { kind: "zero" } },
            { user: cell(2000), assistant: cell(600), reasoning: cell(3800), tools: cell(22100), regions: cell(8800), blocks: { kind: "zero" }, managed: { kind: "zero" }, bodyProtected: cell(11200) },
        ],
        fixed: { kind: "count", tokens: 31400 },
        disclosures: { withheldOutputs: 2 },
    }
    header("CONTEXT TOPOLOGY — Mock topology — not live session data")
    console.log(renderTopology(mock))
}

if (showCooldown) {
    const enabled = [
        flags.distill && "distill",
        flags.compress && "compress",
        flags.prune && "prune",
    ]
        .filter(Boolean)
        .join(", ")
    header(`COOLDOWN MESSAGE (tools: ${enabled})`)
    console.log(wrapCooldownMessage(flags))
}
