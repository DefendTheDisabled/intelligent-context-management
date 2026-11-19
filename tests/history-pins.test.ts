// Commits of this repository that tests and maintainer scripts read from Git must exist in the
// clone that runs them. tests/history-pins.json lists each one and the files that name it.
// Without this check a missing commit shows up late and unevenly: some tests fail on `git show`,
// others skip quietly because their commit is "unavailable".
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const MANIFEST = "tests/history-pins.json"

interface Pin {
    commit: string
    use: string
    sites: Record<string, string[]>
}
interface Manifest {
    labels: Record<string, string>
    pins: Pin[]
}

const manifest: Manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST), "utf8"))

function git(args: string[], input?: string) {
    return spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8", input, maxBuffer: 64 << 20 })
}

const inside = git(["rev-parse", "--is-inside-work-tree"])
const checkout = inside.status === 0 && inside.stdout.trim() === "true"
const skip = checkout ? false : "not a Git checkout: the pinned commits are read from Git"

const tracked = checkout
    ? git(["ls-files", "-z"]).stdout.split("\0").filter(Boolean)
    : []

/** `**` spans folders, `*` stays within one. Paths are repository-relative with forward slashes. */
function globRegExp(pattern: string): RegExp {
    let source = ""
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i]
        if (pattern.startsWith("**/", i)) {
            source += "(?:.*/)?"
            i += 2
        } else if (c === "*") source += "[^/]*"
        else source += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    }
    return new RegExp(`^${source}$`)
}

function filesFor(site: string): string[] {
    if (!site.includes("*")) return tracked.includes(site) ? [site] : []
    const re = globRegExp(site)
    return tracked.filter((path) => re.test(path))
}

function wholeToken(form: string): RegExp {
    return new RegExp(`(?<![0-9a-fA-F])${form}(?![0-9a-fA-F])`)
}

/** Which of `ids` name a commit in this clone. */
function commits(ids: string[]): Set<string> {
    if (ids.length === 0) return new Set()
    const out = git(["cat-file", "--batch-check=%(objecttype)"], ids.map((id) => `${id}^{commit}`).join("\n") + "\n")
    const lines = out.stdout.split("\n")
    return new Set(ids.filter((_, i) => lines[i] === "commit"))
}

describe("history pins", { skip }, () => {
    test("the clone carries full history", () => {
        const shallow = git(["rev-parse", "--is-shallow-repository"]).stdout.trim()
        assert.equal(
            shallow,
            "false",
            "this clone is shallow; the tests read older commits from Git, so fetch the full history " +
                "(git fetch --unshallow, or fetch-depth: 0 in a CI checkout)",
        )
    })

    test("every pinned commit is in the checked-out history", () => {
        // Existence alone is not enough: a repository can keep objects that the published history no
        // longer reaches, such as the commits a history rewrite replaced. A public clone has only
        // what HEAD's history reaches, so that is the test.
        const present = commits(manifest.pins.map((pin) => pin.commit))
        const reachable = new Set(git(["rev-list", "HEAD"]).stdout.split("\n").filter(Boolean))
        const missing = manifest.pins.filter((pin) => !present.has(pin.commit) || !reachable.has(pin.commit))
        assert.deepEqual(
            missing.map((pin) => `${pin.commit} (${pin.use})${present.has(pin.commit) ? ": present, but not in HEAD's history" : ""}`),
            [],
            `${MANIFEST} names commits that are not in this checkout's history. A shallow clone lacks them; ` +
                "a rewritten history needs its pins moved to the rewritten commits, in every file the manifest lists.",
        )
    })

    test("each listed file still names its pin", () => {
        const problems: string[] = []
        for (const pin of manifest.pins) {
            assert.match(pin.commit, /^[0-9a-f]{40}$/, `full commit ID: ${pin.commit}`)
            for (const [site, forms] of Object.entries(pin.sites)) {
                const files = filesFor(site)
                if (files.length === 0) {
                    problems.push(`${site}: no tracked file`)
                    continue
                }
                const texts = files.map((file) => readFileSync(join(ROOT, file), "utf8"))
                for (const form of forms) {
                    if (form.length < 7 || !pin.commit.startsWith(form)) {
                        problems.push(`${site}: ${form} is not an abbreviation of ${pin.commit}`)
                    } else if (!texts.some((text) => wholeToken(form).test(text))) {
                        problems.push(`${site}: ${form} not found`)
                    }
                }
            }
        }
        assert.deepEqual(problems, [])
    })

    test("every commit ID a test or script quotes in code is a listed pin or a declared label", () => {
        // A quoted commit ID of this repository, outside comments, is how a Git read is pinned:
        // "abc1234", `abc1234:path`, "abc1234^", "abc1234..". Comments cite commits freely, and so
        // does prose inside JSON strings, where only a whole "..."-quoted value can be a pin.
        const codeLiteral = /(["'`])([0-9a-f]{7,40})(?=\1|[:^]|\.\.)/g
        const jsonLiteral = /(")([0-9a-f]{7,40})(?=\1|[:^]|\.\.)/g
        const quoted = new Map<string, Set<string>>()
        for (const file of tracked) {
            if (file === MANIFEST) continue
            if (!/^(tests|scripts)\//.test(file) || !/\.(ts|mts|mjs|js|cjs|json)$/.test(file)) continue
            const literal = file.endsWith(".json") ? jsonLiteral : codeLiteral
            const lines = readFileSync(join(ROOT, file), "utf8").split(/\r?\n/)
            for (const raw of lines) {
                const line = raw.trim()
                if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) continue
                for (const match of line.matchAll(literal)) {
                    const id = match[2]
                    if (!/[a-f]/.test(id) || !/\d/.test(id)) continue
                    const files = quoted.get(id) ?? new Set<string>()
                    files.add(file)
                    quoted.set(id, files)
                }
            }
        }
        const isCommit = commits([...quoted.keys()])
        const listed = (id: string, file: string) =>
            manifest.pins.some((pin) =>
                Object.entries(pin.sites).some(
                    ([site, forms]) => forms.includes(id) && filesFor(site).includes(file),
                ),
            )
        const unlisted: string[] = []
        for (const [id, files] of quoted) {
            if (!isCommit.has(id) || id in manifest.labels) continue
            for (const file of files) if (!listed(id, file)) unlisted.push(`${file}: ${id}`)
        }
        assert.deepEqual(
            unlisted,
            [],
            `quoted commit IDs of this repository missing from ${MANIFEST}: add each as a pin site, or as a label if nothing reads it from Git`,
        )
    })
})
