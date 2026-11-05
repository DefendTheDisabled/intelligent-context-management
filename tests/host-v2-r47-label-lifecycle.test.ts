import { test } from "node:test"
import { nativeLabelLifecycle, nativeCallRemoval } from "./native-label-lifecycle-fixture"

test("R47 P19 Core suffix revert/continued work/cold read share exact label coordinates", nativeLabelLifecycle)
test("R47 P19 actual native item removal drops the call but preserves its parent and sibling", nativeCallRemoval)
