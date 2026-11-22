// acf-opencode commits named by ICM's tests, and the skips for the maintainer-only ones.
//
// tests/host-pins.json records which acf-opencode commits are in acf-opencode's published history and which
// come from its unpublished 1.x line. A test that reads a maintainer-only commit must skip, naming it, when
// ICM_HOST_REPO lacks it, and must run (and so fail) under ICM_REQUIRE_V1_ORACLES=1. These tests prove that
// against a repository that lacks those commits, and check the record against the tree.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { m1fV1Skip } from "./host-v2-m1f-v1"
import { maintainerHostCommitSkip } from "./local-checkouts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
interface Pin {
    commit: string
    sites: string[]
    readers?: string[]
}
const record = JSON.parse(readFileSync(join(ROOT, "tests/host-pins.json"), "utf8")) as {
    maintainerOnly: Required<Pin>[]
    public: Pin[]
}
const read = record.maintainerOnly.filter((pin) => pin.readers.length > 0)

function withEnv<T>(vars: Record<string, string | undefined>, body: () => T): T {
    const prior = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
    const set = (values: Record<string, string | undefined>) => {
        for (const [key, value] of Object.entries(values))
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
    }
    set(vars)
    try {
        return body()
    } finally {
        set(prior)
    }
}

/** A repository with one commit and none of acf-opencode's history, as a public clone lacks the 1.x line. */
function hostWithoutV1Line(): { repo: string; head: string } {
    const repo = mkdtempSync(join(tmpdir(), "host-without-v1-line-"))
    const env = {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
    }
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env }).trim()
    git("init", "-q")
    writeFileSync(join(repo, "file.txt"), "one\n")
    git("add", "file.txt")
    git("commit", "-q", "-m", "one")
    return { repo, head: git("rev-parse", "HEAD") }
}

test("each maintainer-only commit a test reads skips, naming the commit, against a clone that lacks it", () => {
    assert.ok(read.length >= 2, "the record lists the maintainer-only commits that tests read")
    const { repo } = hostWithoutV1Line()
    withEnv({ ICM_HOST_REPO: repo, ICM_REQUIRE_V1_ORACLES: undefined }, () => {
        for (const pin of read) {
            const reason = maintainerHostCommitSkip(pin.commit)
            assert.ok(reason, `${pin.commit.slice(0, 10)} is absent, so its readers skip`)
            assert.ok(reason.includes(pin.commit.slice(0, 10)), `the reason names the commit: ${reason}`)
        }
    })
})

test("ICM_REQUIRE_V1_ORACLES=1 makes a missing maintainer-only commit a failure, not a skip", () => {
    const { repo } = hostWithoutV1Line()
    withEnv({ ICM_HOST_REPO: repo, ICM_REQUIRE_V1_ORACLES: "1" }, () => {
        for (const pin of read) assert.equal(maintainerHostCommitSkip(pin.commit), false)
    })
})

test("a commit the clone holds runs, and a missing or broken ICM_HOST_REPO is not mistaken for a missing commit", () => {
    const { repo, head } = hostWithoutV1Line()
    const notGit = mkdtempSync(join(tmpdir(), "not-a-repository-"))
    mkdirSync(join(notGit, "inside"))
    withEnv({ ICM_HOST_REPO: repo, ICM_REQUIRE_V1_ORACLES: undefined }, () =>
        assert.equal(maintainerHostCommitSkip(head), false, "CONTROL: a present commit is not skipped"),
    )
    withEnv({ ICM_HOST_REPO: join(notGit, "inside"), ICM_REQUIRE_V1_ORACLES: undefined }, () =>
        assert.equal(maintainerHostCommitSkip(read[0].commit), false, "not a repository: the test fails, naming it"),
    )
    withEnv({ ICM_HOST_REPO: undefined, ICM_REQUIRE_V1_ORACLES: undefined }, () =>
        assert.equal(maintainerHostCommitSkip(read[0].commit), false, "unset: the test fails, naming the variable"),
    )
})

test("the v1 range-oracle tests skip for the missing oracle first, then for the missing host commit", () => {
    const { repo } = hostWithoutV1Line()
    // The commit comes from the record, so this file names no maintainer-only commit itself.
    const host = record.maintainerOnly.find((pin) => pin.readers.includes("tests/host-v2-m1f-v1.ts"))
    assert.ok(host, "the record lists the range oracle's host commit")
    const named = new RegExp(`acf-opencode commit ${host.commit.slice(0, 10)}`)
    withEnv({ ICM_HOST_REPO: repo, ICM_V1_PHASE_ORACLE: undefined, ICM_REQUIRE_V1_ORACLES: undefined }, () =>
        assert.match(String(m1fV1Skip()), /ICM_V1_PHASE_ORACLE/),
    )
    withEnv({ ICM_HOST_REPO: repo, ICM_V1_PHASE_ORACLE: repo, ICM_REQUIRE_V1_ORACLES: undefined }, () =>
        assert.match(String(m1fV1Skip()), named),
    )
    withEnv({ ICM_HOST_REPO: repo, ICM_V1_PHASE_ORACLE: repo, ICM_REQUIRE_V1_ORACLES: "1" }, () =>
        assert.equal(m1fV1Skip(), false),
    )
})

test("tests/host-pins.json matches the tree", (t) => {
    let git = true
    try {
        execFileSync("git", ["-C", ROOT, "rev-parse", "--git-dir"], { stdio: "ignore" })
    } catch {
        git = false
    }
    const form = (pin: Pin) => pin.commit.slice(0, 9)
    for (const pin of [...record.maintainerOnly, ...record.public]) {
        assert.match(pin.commit, /^[0-9a-f]{40}$/)
        for (const site of pin.sites)
            assert.ok(readFileSync(join(ROOT, site), "utf8").includes(form(pin)), `${site} names ${form(pin)}`)
    }
    for (const pin of record.maintainerOnly)
        for (const reader of pin.readers) assert.ok(pin.sites.includes(reader), `${reader} is a listed site`)
    if (!git) return t.skip("not a Git checkout: the completeness check needs git grep")
    // Completeness: nowhere else names a maintainer-only commit, so a new reader cannot go unguarded unnoticed.
    for (const pin of record.maintainerOnly) {
        let found: string[] = []
        try {
            found = execFileSync(
                "git",
                ["-C", ROOT, "grep", "-l", "-I", form(pin), "--", "lib", "tests", "scripts", "c0-pin.json", ":!tests/host-pins.json"],
                { encoding: "utf8" },
            )
                .trim()
                .split("\n")
                .filter(Boolean)
        } catch {
            found = []
        }
        assert.deepEqual(found.sort(), [...pin.sites].sort(), `${form(pin)} sites`)
    }
})
