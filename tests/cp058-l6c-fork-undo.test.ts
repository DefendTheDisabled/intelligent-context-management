import { describe, it } from "node:test"
import { witnessNativeForkUnit } from "./host-v2-fork-unit-fixture"

/**
 * CP-ctx-058 L6c — §5.6 population (d): historical fork-producer and undo/restore contract.
 *
 * R47 removed the v1 custody writer, and CP-ctx-074 necessity R2 removed the v1 graph-fork
 * projector it called (`output-authority-graph-fork.ts`, `output-authority-fork-candidate.ts`,
 * `ref-remap.ts`). The two cases that drove that projector through a serialized, cold-loaded
 * child went with it: ICM 3.x forks through Core's remap and `lifecycle.ts`'s fork reaction, not
 * a sidecar written for the child. The two native replacement cases below use real Core
 * fork/lifecycle/read for whole-unit omission and inherited-binding normalization. This is
 * component evidence, not native runner acceptance or a waiver of the M3 legacy converter's
 * obligations.
 */
describe("CP-ctx-058 L6c — §5.6 population (d): fork", () => {
    it("R47 reduced carry replacement: Core drops an uncopyable whole unit, without a phantom graph", async () => {
        // R47 retires warning/migration/old cutoff fields, NOT whole-unit integrity.
        // The actual Core fork/lifecycle/M1b read checks the uncopyable anchor,
        // absence of every unit record, no phantom graph, and warm/cold reading admission.
        await witnessNativeForkUnit(true, false)
    })

    it("R47 release replacement: own Core preparation earns a binding after unbound inherited usage", async () => {
        // Native credit is bound by R76, not by the retired sidecar time cutoff.
        // Same real child: inherited usage demonstrably unbound first, then a real
        // Core preparation and own usage earn a binding. Real application credit is
        // independently checked by the two R76 accounting-kernel tests.
        await witnessNativeForkUnit(true, true)
    })
})
