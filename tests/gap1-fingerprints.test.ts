/**
 * Gap study X2 (review 2f6b23a9 GAP-6): the canonical encoder builds a node's path only when it
 * throws, and decodeRecordFacts hashes a candidate's two integrity digests from one serialization of
 * the members its origin proof does not change. Both must be byte-identical to the eager forms,
 * errors included: the same name, message and path, thrown at the same node in the same order.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import {
    CanonicalSerializationError,
    candidateRecordIntegrityHasher,
    computeCandidateRecordIntegrity,
    stableCanonicalJson,
} from "../lib/state/fingerprints"

/** The encoder as it was before X2, verbatim in behaviour: the reference arm. */
function eagerCanonicalJson(value: unknown): string {
    const seen = new Set<object>()
    const encode = (node: unknown, path: string): string => {
        if (node === null) return "null"
        const type = typeof node
        if (type === "number") {
            if (!Number.isFinite(node as number))
                throw new CanonicalSerializationError(`non-finite number ${String(node)} cannot be canonically serialized`, path)
            return JSON.stringify(node)
        }
        if (type === "string" || type === "boolean") return JSON.stringify(node)
        if (type === "undefined" || type === "function" || type === "symbol" || type === "bigint")
            throw new CanonicalSerializationError(`value of type ${type} cannot be canonically serialized`, path)
        const obj = node as object
        if (seen.has(obj)) throw new CanonicalSerializationError("circular reference", path)
        seen.add(obj)
        try {
            if (Array.isArray(node)) {
                const encoded: string[] = []
                for (let i = 0; i < node.length; i++) {
                    if (!Object.prototype.hasOwnProperty.call(node, i))
                        throw new CanonicalSerializationError("sparse array hole cannot be canonically serialized", `${path}[${i}]`)
                    encoded.push(encode(node[i], `${path}[${i}]`))
                }
                return `[${encoded.join(",")}]`
            }
            const proto = Object.getPrototypeOf(node)
            if (proto !== Object.prototype && proto !== null)
                throw new CanonicalSerializationError(`non-plain object (${(node as any)?.constructor?.name ?? "unknown prototype"}) ` +
                    `cannot be canonically serialized; convert it to plain data first`, path)
            const record = node as Record<string, unknown>
            return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${encode(record[key], path ? `${path}.${key}` : key)}`).join(",")}}`
        } finally { seen.delete(obj) }
    }
    return encode(value, "")
}

const outcome = (f: () => string) => {
    try { return { ok: f() } } catch (error) {
        const e = error as CanonicalSerializationError
        return { error: { name: e.name, message: e.message, path: e.path, instance: e instanceof CanonicalSerializationError } }
    }
}

const shared = { deep: [1, { z: "é😀\u0000\"\\", a: [null, true, false, -0, 1.5e300] }] }
const sparse: unknown[] = [1]; sparse[2] = 3
const circular: Record<string, unknown> = { a: 1 }; circular.self = { back: circular }
const corpus: Record<string, unknown> = {
    empty: {},
    emptyArray: [],
    nested: { b: [{ c: { d: [[["x"]]] } }], a: "1", "": { "": [] }, "0": { "10": "n", "9": "m" } },
    repeated: { left: shared, right: shared, list: [shared, shared] },
    nullProto: Object.assign(Object.create(null), { y: 2, x: 1 }),
    unicodeKeys: { "é": 1, "😀": [2], "a.b": { "c[0]": 3 } },
    rootString: "plain",
    rootNumber: 42,
    rootNull: null,
    // Errors, at the root and deep, in arrays and objects.
    nan: { a: { b: [0, NaN] } },
    infinity: [Infinity],
    undefinedMember: { a: [{ b: undefined }] },
    fn: { k: () => 1 },
    symbol: [[Symbol("s")]],
    bigint: { "": { "": 1n } },
    hole: { list: sparse },
    rootHole: sparse,
    cycle: circular,
    map: { m: new Map([[1, 2]]) },
    date: [{ when: new Date(0) }],
    rootUndefined: undefined,
    emptyKeyPath: { "": [{ "": NaN }] },
    siblings: { a: 1, b: { c: 2, d: NaN } },
}

test("Gap study X2: the lazy-path encoder writes and throws exactly what the eager encoder did", () => {
    for (const [name, value] of Object.entries(corpus)) {
        const expected = outcome(() => eagerCanonicalJson(value)), actual = outcome(() => stableCanonicalJson(value))
        assert.deepEqual(actual, expected, name)
    }
    // Calibration: the corpus exercises errors at nested paths, not only valid output.
    const paths = Object.values(corpus).map((value) => outcome(() => eagerCanonicalJson(value)).error?.path).filter((p) => p !== undefined)
    assert.ok(paths.includes("a.b[1]") && paths.includes("list[1]") && paths.includes("[1]") && paths.includes("[0].") && paths.includes("b.d") && paths.includes(""),
        `calibration: nested, root and empty-key paths are compared (${JSON.stringify(paths)})`)
})

/** A candidate-shaped record: the hasher reads only the four named members and the rest. */
function candidate(over: Record<string, unknown> = {}) {
    return {
        kind: "exact-compress", authoredKey: "k", recordId: "rec_é😀", blockId: 7,
        selectedSourceMessageIds: ["msg_a", "msg_b"], omittedMessageIds: ["msg_a"], outputEffects: [{ callId: "c1", disposition: "omitted" }],
        commit: { revision: 12, author: { kind: "tool" }, tail: ["p1", "p2"] },
        forkLineage: [{ from: "ses_a", at: 3 }],
        originProof: { kind: "placeholder", note: "\u0000" },
        recordIntegrityFingerprint: "ignored",
        ...over,
    } as any
}

test("Gap study X2: the shared-serialization hasher equals computeCandidateRecordIntegrity for each origin, errors included", () => {
    const record = candidate(), integrity = candidateRecordIntegrityHasher(record)
    const first = integrity(record.originProof)
    assert.equal(first, computeCandidateRecordIntegrity(record), "the first digest, under the record's own origin proof")
    const bound = { kind: "bound-candidate", originBoundFingerprint: first }
    assert.equal(integrity(bound), computeCandidateRecordIntegrity({ ...record, originProof: bound }), "the second, under the bound proof")
    assert.notEqual(integrity(bound), first, "calibration: the origin proof changes the digest")
    // The literal tag/NUL/payload form, independently of both implementations' shared encoder.
    const { recordIntegrityFingerprint: _r, originProof: _o, forkLineage, commit, ...currentTopology } = record
    assert.equal(integrity(bound), createHash("sha256").update(`icm-cp054-output-record-candidate-v1\0${eagerCanonicalJson({
        originProof: bound, currentTopology, currentCommit: commit, forkLineage })}`, "utf8").digest("hex"))
    // Errors: in the shared prefix (thrown when the hasher is made, as the first call threw) and in the origin.
    for (const [name, over] of Object.entries({ commit: { commit: undefined }, topology: { omittedMessageIds: [1, NaN] }, lineage: { forkLineage: [new Date(0)] } })) {
        const bad = candidate(over)
        assert.deepEqual(outcome(() => candidateRecordIntegrityHasher(bad)(bad.originProof)), outcome(() => computeCandidateRecordIntegrity(bad)), name)
        assert.ok(outcome(() => computeCandidateRecordIntegrity(bad)).error, `calibration: ${name} throws`)
    }
    const origin = { kind: "bound-candidate", originBoundFingerprint: undefined }
    assert.deepEqual(outcome(() => integrity(origin)), outcome(() => computeCandidateRecordIntegrity({ ...record, originProof: origin })), "an invalid origin")
    assert.equal(outcome(() => integrity(origin)).error?.path, "originProof.originBoundFingerprint")
})
