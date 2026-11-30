// Author: Associate-GPT 2026-11-01T01:01-05:00
// INPUT correspondence only. No ICM mapper, graph, reader, compiler or expected values.
import assert from "node:assert/strict"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Action, CaseSpec, InputRow, Invocation } from "./icm3-a1-spec"

type Stage = Extract<Action, { op: "stage" }>

// Declared Core label binding, not an import of the implementation under test.
// Control rows (system/agent/model/idle) consume no Core ordinal. A plain completed
// checkpoint is Uc then As in native v1, but ONE address/ordinal in native v2.
const numbered = new Set([
    "user",
    "synthetic",
    "skill",
    "shell",
    "location-switched",
    "assistant",
    "compaction",
])
const messageRef = (ordinal: number) => `msg${String(ordinal).padStart(4, "0")}`
export const callKey = (at: Invocation) => JSON.stringify([at.messageID, at.callID])
export const isPlainCheckpoint = (row: InputRow) =>
    row.message.type === "compaction" &&
    row.message.status === "completed" &&
    row.message.native === undefined

/** Rebuild from the currently stored prefix, not an active/presented population. */
export function refCorrespondence(rows: readonly InputRow[]): ReadonlyMap<string, string> {
    const refs = new Map<string, string>()
    let native = 0,
        core = 0
    for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
        if (!numbered.has(row.message.type) || row.message.id.startsWith("ctx_")) continue
        const ref = messageRef(core++)
        refs.set(messageRef(native++), ref)
        if (isPlainCheckpoint(row)) refs.set(messageRef(native++), ref)
    }
    return refs
}

/** Only an actual ref field calls this; free summary/distillation/content text never does. */
export function toolRef(ref: string, rows: readonly InputRow[]): string {
    const match = /^(msg\d{4,})(-.*)?$/.exec(ref)
    if (!match) return ref // bN and deliberately invalid grammar stay handler inputs.
    const translated = refCorrespondence(rows).get(match[1])
    assert.ok(translated, `native-v1 ref ${ref} is absent from the current raw prefix`)
    return translated + (match[2] ?? "")
}

export function translateArgs(tool: Stage["tool"], args: any, rows: readonly InputRow[]): any {
    const out = structuredClone(args)
    const ref = (value: string) => toolRef(value, rows)
    if (tool === "prune") {
        if (Array.isArray(out.ids)) out.ids = out.ids.map(ref)
    } else if (tool === "extract-distill") {
        if (Array.isArray(out.targets))
            out.targets = out.targets.map((target: any) => ({ ...target, id: ref(target.id) }))
    } else {
        if (out.content) {
            out.content.startId = ref(out.content.startId)
            out.content.endId = ref(out.content.endId)
        }
        if (Array.isArray(out.preserve)) out.preserve = out.preserve.map(ref)
        if (Array.isArray(out.replace)) out.replace = out.replace.map(ref)
    }
    return out
}

/** Same event/through input for both runners. IDs follow projector.ts at ae46ce0103 (the same forkedID at b418ce8acc). */
export function forkInput(name: string, target: string, rows: readonly Pick<InputRow, "seq">[]) {
    return {
        sessionID: target,
        eventID: `evt_a1_${name}_fork`,
        through: Math.max(-1, ...rows.map((row) => row.seq)),
    }
}
export function forkMessageID(eventID: string, seq: number): string {
    return SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(eventID)}_${seq}`)
}

export interface V2Form {
    /** Encoded raw v2 rows, with every actual staging INPUT already rewritten. */
    initial: InputRow[]
    /** Initial plus append rows, including rows later removed by confirmed undo. */
    all: InputRow[]
    /** Translated stages/promotions/appends. Supplied Core steps are untouched. */
    actions: Action[]
    /** Original spec invocation -> native-v2 INPUT; never an expected presentation. */
    counterparts: ReadonlyMap<string, any>
    inputFor(at: Invocation): any
}

/**
 * Assemble the WHOLE input before either runner executes. In particular, a first
 * observation must not see pre-rewrite author calls (the old I-3 trap). There is no
 * derivation from compiled records, including for the R68/R73/R74 wrapper binding.
 */
export function v2Form(spec: CaseSpec): V2Form {
    const initial = structuredClone(spec.rows)
    const actions = structuredClone(spec.actions)
    const all = [
        ...initial,
        ...actions.flatMap((action) => (action.op === "append" ? [action.row] : [])),
    ]
    const byID = new Map(all.map((row) => [row.message.id, row]))
    assert.equal(byID.size, all.length, `${spec.name}: raw input IDs must be unique`)
    const counterparts = new Map<string, any>()
    let current = [...initial]
    for (const action of actions) {
        if (action.op === "stage") {
            const row = byID.get(action.at.messageID)
            const calls = (row?.message.content ?? []).filter(
                (item: any) => item.type === "tool" && item.id === action.at.callID,
            )
            assert.equal(
                calls.length,
                1,
                `${spec.name}: actual stage needs its unique stored author call`,
            )
            assert.ok(
                current.some((item) => item.message.id === action.at.messageID),
                `${spec.name}: stage author is not stored yet`,
            )
            assert.deepEqual(
                calls[0].state.input,
                action.args,
                `${spec.name}: stored native-v1 stage input differs from the spec`,
            )
            action.args = translateArgs(action.tool, action.args, current)
            calls[0].state.input = structuredClone(action.args)
            const key = callKey(action.at)
            assert.ok(!counterparts.has(key), `${spec.name}: repeated author-call invocation`)
            counterparts.set(key, structuredClone(action.args))
        } else if (action.op === "promote") {
            action.refs = action.refs.map((ref) => toolRef(ref, current))
        } else if (action.op === "append") {
            current.push(action.row)
        } else if (action.op === "revert") {
            current = current.filter((row) => row.seq < action.seq)
        } else if (action.op === "fork") {
            // Input chronology only. Actual Core copies rows/records; actual ICM
            // reads/remaps opaque metadata. Do not transplant a graph here.
            const input = forkInput(spec.name, action.target, current)
            current = current
                .filter((row) =>
                    row.message.type === "assistant"
                        ? row.message.time.completed !== undefined
                        : !["shell", "compaction"].includes(row.message.type) ||
                          row.message.status !== "running",
                )
                .map((row) => ({
                    ...row,
                    message: { ...row.message, id: forkMessageID(input.eventID, row.seq) },
                }))
        }
        // core.step values already speak Core. No recursive/heuristic translation.
    }
    return {
        initial,
        all,
        actions,
        counterparts,
        inputFor(at) {
            const key = callKey(at)
            assert.ok(
                counterparts.has(key),
                `${spec.name}: no actual staging counterpart for ${key}`,
            )
            return structuredClone(counterparts.get(key))
        },
    }
}
