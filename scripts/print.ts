#!/usr/bin/env npx tsx

import { renderSystemPrompt, renderNudge, type ToolFlags } from "../lib/prompts/index.js"
import {
    wrapManageableItems,
    wrapCooldownMessage,
} from "../lib/messages/inject.js"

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
const showNudge = args.includes("--nudge")
const showPruneList = args.includes("--prune-list")
const showCooldown = args.includes("--cooldown")
const showHelp = args.includes("--help") || args.includes("-h")

if (
    showHelp ||
    (!showSystem && !showNudge && !showPruneList && !showCooldown)
) {
    console.log(`
Usage: bun run icm [TYPE] [-d] [-c] [-p]

Types:
  --system            System prompt
  --nudge             Nudge prompt
  --prune-list        Example manageable items list
  --cooldown          Cooldown message after pruning

Tool flags (for --system and --nudge):
  -d, --distill       Enable distill tool
  -c, --compress      Enable compress tool
  -p, --prune         Enable prune tool

If no tool flags specified, all are enabled.

Examples:
   bun run icm --system -d -c -p   # System prompt with all tools
  bun run icm --system -p         # System prompt with prune only
  bun run icm --nudge -d -c       # Nudge with distill and compress
  bun run icm --prune-list        # Example manageable items list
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

if (showNudge) {
    const enabled = [
        flags.distill && "distill",
        flags.compress && "compress",
        flags.prune && "prune",
    ]
        .filter(Boolean)
        .join(", ")
    header(`NUDGE (tools: ${enabled})`)
    console.log(renderNudge(flags))
}

if (showPruneList) {
    header("MANAGEABLE ITEMS LIST (mock example)")
    const mockList = `5: read, /path/to/file.ts
8: bash, npm run build
12: glob, src/**/*.ts
15: read, /path/to/another-file.ts`
    console.log(wrapManageableItems(mockList))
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
