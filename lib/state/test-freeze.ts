/**
 * Test-only immutability guards for state the cost fix shares instead of cloning.
 *
 * Sharing a structure is safe only while nobody writes into it in place. The test preload sets
 * `ICM_TEST_RAW_FREEZE=1` (`tests/xdg-isolate.mjs`), and the shared structures are then frozen,
 * so an in-place writer throws in every suite instead of silently corrupting what the next reader
 * sees. Production never freezes: the flag is read once at load, and every guard is a no-op.
 */
const ACTIVE = process.env.ICM_TEST_RAW_FREEZE === "1"

export const testFreezeActive = (): boolean => ACTIVE

/** Deep-freeze plain objects, arrays, Maps' and Sets' members (not the collections' own slots,
 * which `Object.freeze` cannot lock; callers that share collections copy them). */
export function deepFreezeForTests<T>(value: T): T {
    if (!ACTIVE) return value
    const seen = new Set<object>()
    const visit = (node: unknown) => {
        // A frozen node was frozen with its members (post-order below); skip the walk. This also keeps
        // repeated valuations of one shared graph cheap in tests.
        if (!node || typeof node !== "object" || seen.has(node) || Object.isFrozen(node)) return
        seen.add(node)
        if (node instanceof Map) { for (const [key, item] of node) { visit(key); visit(item) } return }
        if (node instanceof Set) { for (const item of node) visit(item); return }
        for (const key of Object.keys(node)) visit((node as Record<string, unknown>)[key])
        Object.freeze(node)
    }
    visit(value)
    return value
}
