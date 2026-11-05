import { test } from "node:test"
import { witnessNativeLabelTargets } from "./native-label-target-fixture"
test("R47 P19 Core revert preserves live queue/grant/raw targets and confusable label coordinates", async () => {
    await witnessNativeLabelTargets(true)
})
test("R47 P19 control: unchanged Core prefix preserves the same real operations and grants", async () => {
    await witnessNativeLabelTargets(false)
})
