import { test } from "node:test"
import { witnessStoredOverflowAsOf } from "./native-stored-overflow-fixture"

test("R47 OV1: actual stored overflow stays as-of when empty execute closes before first delivery", async () => {
    await witnessStoredOverflowAsOf(true)
})
test("R47 OV1 control: actual stored overflow delivery preserves the still-open phase", async () => {
    await witnessStoredOverflowAsOf(false)
})
