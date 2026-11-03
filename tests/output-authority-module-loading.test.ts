import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// CP074 §2.13 retires lib/fork.ts, not these retained historical decode/graph entry points.
for (const entry of ["lib/state/output-authority-graph-fork.ts", "lib/state/output-authority-fork-candidate.ts", "lib/state/persistence.ts", "lib/state/output-authority-transaction-candidate.ts"]) {
    test(`cold ${entry} entry initializes the retained lazy runtime cycle before use`, () => {
        const result = execFileSync(process.execPath, ["--import", "./tests/xdg-isolate.mjs", "--import", "tsx", "--input-type=module", "-e", `
            await import(${JSON.stringify(`./${entry}`)});
            const { createSessionState } = await import('./lib/state/state.ts');
            const { snapshotPersistedSessionState } = await import('./lib/state/persistence.ts');
            const { serializeCandidateV7, CandidateSidecarTransaction } = await import('./lib/state/output-authority-transaction-candidate.ts');
            const state = createSessionState();
            const bytes = serializeCandidateV7(snapshotPersistedSessionState(state), []);
            const tx = new CandidateSidecarTransaction(bytes, []);
            if (tx.snapshot().candidate.persistedVersion !== 7) throw Error('not initialized');
            console.log('ready');
        `], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" })
        assert.equal(result.trim(), "ready")
    })
}
