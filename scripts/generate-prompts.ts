#!/usr/bin/env tsx
/**
 * Prebuild script that generates TypeScript files from Markdown prompts, and
 * from the standalone archive-reader templates (CP-044 C-20).
 *
 * This solves the issue where readFileSync with __dirname fails when the
 * package is bundled by Bun (see issue #222, PR #272, #327).
 *
 * The .md files are kept for convenient editing, and this script generates
 * .ts files with exported string constants that bundle correctly.
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, unlinkSync } from "node:fs"
import { dirname, join, basename } from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROMPTS_DIR = join(__dirname, "..", "lib", "prompts")
const CODEGEN_DIR = join(PROMPTS_DIR, "_codegen")
const READER_TEMPLATE_DIR = join(__dirname, "templates", "archive-reader")
const READER_CODEGEN_DIR = join(__dirname, "..", "lib", "log-maintenance", "_codegen")

/** Escape a file's content for safe embedding in a template literal. */
function escapeForTemplateLiteral(content: string): string {
    return content.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${")
}

/** `read-archive.mjs` -> `READ_ARCHIVE_MJS` */
function constNameFor(fileName: string): string {
    return fileName.toUpperCase().replace(/[-.]/g, "_")
}

// Ensure _codegen directory exists
mkdirSync(CODEGEN_DIR, { recursive: true })

// MIGRATION - Clean up old generated files from the prompts directory root (they're now in _codegen/)
const oldGeneratedFiles = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".generated.ts"))
for (const file of oldGeneratedFiles) {
    unlinkSync(join(PROMPTS_DIR, file))
    console.log(`Cleaned up old: ${file}`)
}

// Find all .md files in the prompts directory
const mdFiles = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"))

for (const mdFile of mdFiles) {
    const mdPath = join(PROMPTS_DIR, mdFile)
    const baseName = basename(mdFile, ".md")
    const constName = baseName.toUpperCase().replace(/-/g, "_")
    const tsPath = join(CODEGEN_DIR, `${baseName}.generated.ts`)

    const content = readFileSync(mdPath, "utf-8").replace(/^[ \t]*<!--(?:(?!-->)[\s\S])*-->[ \t]*(?:\r?\n|$)/gm, "")

    // Escape backticks and ${} template expressions for safe embedding in template literal
    const escaped = escapeForTemplateLiteral(content)

    const tsContent = `// AUTO-GENERATED FILE - DO NOT EDIT
// Generated from ${mdFile} by scripts/generate-prompts.ts
// To modify, edit ${mdFile} and run \`npm run generate:prompts\`

export const ${constName} = \`${escaped}\`
`

    writeFileSync(tsPath, tsContent)
    console.log(`Generated: ${baseName}.generated.ts`)
}

console.log(`Done! Generated ${mdFiles.length} TypeScript file(s) from Markdown prompts.`)

// ---------------------------------------------------------------------------
// CP-044 C-20 — the standalone archive reader (§5.4) and its instructions
// (§5.5), emitted as one module so the shipped artifact lives inside dist/
// with no `package.json` `files` entry and no runtime missing-file path.
// ---------------------------------------------------------------------------

mkdirSync(READER_CODEGEN_DIR, { recursive: true })

const readerFiles = readdirSync(READER_TEMPLATE_DIR)
    .filter((f) => !f.startsWith("."))
    .sort()

const readerDeclarations = readerFiles
    .map((fileName) => {
        const content = readFileSync(join(READER_TEMPLATE_DIR, fileName), "utf-8")
        return `export const ${constNameFor(fileName)} = \`${escapeForTemplateLiteral(content)}\`\n`
    })
    .join("\n")

const readerManifest = readerFiles
    .map((fileName) => `    { name: "${fileName}", content: ${constNameFor(fileName)} },`)
    .join("\n")

const readerModule = `// AUTO-GENERATED FILE - DO NOT EDIT
// Generated from scripts/templates/archive-reader/ by scripts/generate-prompts.ts
// To modify, edit the templates in that directory and run \`npm run generate:prompts\`

${readerDeclarations}
/** Every file ICM installs into <logRoot>/archive-reader/, and nothing else. */
export const ARCHIVE_READER_FILES: ReadonlyArray<{ name: string; content: string }> = [
${readerManifest}
]
`

writeFileSync(join(READER_CODEGEN_DIR, "reader.generated.ts"), readerModule)
console.log(
    `Generated: log-maintenance/_codegen/reader.generated.ts from ${readerFiles.length} archive-reader template(s).`,
)
