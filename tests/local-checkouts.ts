// Where the full suite finds the other checkouts and tools some tests read. The public tests
// (`npm run test:public`) need none of these. tests/README.md describes running the full suite.

/** An acf-opencode clone holding the commits the tests pin, c0-pin.json's among them. */
export function hostRepo(): string {
    const repo = process.env.ICM_HOST_REPO
    if (!repo)
        throw new Error(
            "Set ICM_HOST_REPO to an acf-opencode clone holding the pinned commits (see tests/README.md).",
        )
    return repo
}

/** The Bun executable acf-opencode's build runs on (1.4.2), for instruments that start host code. */
export function hostBun(): string {
    const bun = process.env.ICM_HOST_BUN
    if (!bun) throw new Error("Set ICM_HOST_BUN to the Bun 1.4.2 executable (see tests/README.md).")
    return bun
}
