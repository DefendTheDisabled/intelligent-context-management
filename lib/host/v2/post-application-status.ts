import { randomUUID } from "node:crypto"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { ContextDomain, View } from "./owner-contract"
import { ICM_RECORD_META_VERSION, type IcmRecordMeta } from "./records/meta"
import { assertIcmReady } from "./state-commit"

/**
 * CP-ctx-094 C-2: withhold the status figure that an application has already made stale.
 *
 * Under stored delivery the notice a preparation stores (`prep:<row>`) is first read at the NEXT model
 * call, after the response to that row (CP-ctx-065, context-management:1964). When that response runs an
 * `execute-management` that applies a queue, the figure in it describes the request before the
 * application, yet it lands after the execute result (context-management:3117). This module keeps that one
 * row out of the agent's view: at the next preparation, before Core loads the history, it commits a Core
 * omission of the row. The row was never presented, so nothing the model has read changes and no cached
 * prefix moves. The next preparation's own status follows as usual.
 *
 * Narrow on purpose:
 * - only a notice that is nothing but status lines is withheld (a notice carrying anything else keeps
 *   all of it);
 * - only after an application the response authored (a Core commit by that row's tool call with records);
 *   an execute that applied nothing, a staging step and a floor change nothing here;
 * - only a row no later response has been generated from.
 *
 * The omission is the existing carrier-less "floor" omission every ICM build reads (a message removed
 * without a block, `records/compile.ts`), so no new record kind or saved field exists. If Core loaded the
 * history before the omission landed (it stops waiting for preRender at its budget), the row was
 * presented after all; the next preparation retires the omission before its own load, so history again
 * matches what the model read.
 */

/** The opening every context figure carries (`formatContextFigure`, lib/messages/inject.ts). */
export const CONTEXT_STATUS_PREFIX = "ICM · [context: "

/** A stored notice whose every line is a context figure. */
export function isStatusOnlyNotice(text: string): boolean {
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean)
    return lines.length > 0 && lines.every((line) => line.startsWith(CONTEXT_STATUS_PREFIX))
}

/** The prepared row a preparation key names: `prep:<row>` or `prep:<row>:floor`. */
export function preparationKeyRow(key: string): SessionMessage.ID | undefined {
    const match = /^prep:([^:]+)(?::floor)?$/.exec(key)
    return match ? (match[1] as SessionMessage.ID) : undefined
}

type Commit = Parameters<ContextDomain["commit"]>[1]
type Result = Awaited<ReturnType<ContextDomain["commit"]>>
type Outcome = "withheld" | "kept" | "refused" | "failed" | "restored"

interface Stored {
    readonly row: SessionMessage.ID
    readonly notice: SessionMessage.ID
}
interface Withheld {
    readonly record: string
    readonly notice: SessionMessage.ID
    readonly revision: number
    /** Set by the first `project` after the omission: whether that request was loaded before it. */
    presented?: "after" | "before"
}

export function createPostApplicationStatus(options: {
    core: Pick<ContextDomain, "view" | "commit">
    /** Accounting observes ICM's own accepted commits, so its next preparation needs no revision repair. */
    observeCommit?: (sessionID: string, batch: Commit, result: Result, authorSeq: number) => void
    log: (sessionID: Session.ID, message: string, details: Record<string, unknown>) => void
    now?: () => number
}) {
    const stored = new WeakMap<object, Stored>()
    const withheld = new WeakMap<object, Withheld>()
    /** How many requests Core has projected per entry: a change means Core has already loaded a request. */
    const projects = new WeakMap<object, number>()
    const now = options.now ?? (() => performance.now())
    /** Core's preparation bound: the newest row that is neither a user-only note nor an unfinished reply. */
    const boundSeq = (view: View) => view.rows.filter((row) => !row.userOnly).at(-1)?.seq ?? 0
    const commit = async (sessionID: Session.ID, entry: object, build: (view: View) => Commit | string) => {
        for (let attempt = 0; attempt < 2; attempt++) {
            const view = await options.core.view(sessionID, { presented: false })
            const batch = build(view)
            if (typeof batch === "string") return { outcome: "kept" as const, reason: batch }
            assertIcmReady(options.core, sessionID, entry)
            const result = await options.core.commit(sessionID, batch)
            if (result.ok) {
                options.observeCommit?.(sessionID, batch, result, boundSeq(view))
                return { outcome: "committed" as const, revision: result.revision }
            }
            if (!result.rejected.every((item) => item.code === "stale-base")) return { outcome: "refused" as const, rejected: result.rejected }
        }
        return { outcome: "refused" as const, rejected: [{ code: "stale-base" }] }
    }
    return {
        /** A preparation notice was stored; only a status-only one can later be withheld. */
        noticeStored(entry: object, key: string, text: string, id: string | undefined) {
            const row = preparationKeyRow(key)
            if (!row) return
            if (id && isStatusOnlyNotice(text)) stored.set(entry, { row, notice: id as SessionMessage.ID })
            else stored.delete(entry)
        },
        /** `project`: the presentation revision Core loaded this request from. */
        presented(entry: object, revision: number) {
            projects.set(entry, (projects.get(entry) ?? 0) + 1)
            const item = withheld.get(entry)
            if (item && !item.presented) item.presented = revision < item.revision ? "before" : "after"
        },
        /** Start of a preparation: the mark `withhold` compares, so it never omits a row Core has loaded. */
        mark(entry: object): number {
            return projects.get(entry) ?? 0
        },
        /** Start of a preparation: undo an omission Core loaded too late to honour. */
        async restoreLate(sessionID: Session.ID, entry: object): Promise<Outcome | undefined> {
            const item = withheld.get(entry)
            if (!item?.presented) return undefined
            withheld.delete(entry)
            if (item.presented === "after") return undefined
            try {
                const result = await commit(sessionID, entry, (view) =>
                    view.records.some((record) => record.id === item.record && !record.retired)
                        ? { base: view.revision, author: { kind: "preparation" }, records: [], retire: [item.record] }
                        : "already retired")
                options.log(sessionID, "Post-application status omission retired; the request was loaded before it", {
                    record: item.record, notice: item.notice, result: result.outcome })
                return result.outcome === "committed" ? "restored" : result.outcome === "kept" ? "kept" : "refused"
            } catch (error) {
                options.log(sessionID, "Post-application status omission retirement failed", { record: item.record, error: String(error) })
                return "failed"
            }
        },
        /** End of a preparation: withhold the previous row's status if that row's response applied. */
        async withhold(sessionID: Session.ID, entry: object, applied: boolean, mark: number): Promise<Outcome | undefined> {
            const item = stored.get(entry)
            if (!item || !applied) return undefined
            stored.delete(entry)
            const started = now()
            const record = `icm_${randomUUID()}_${"1".padStart(16, "0")}`
            const loaded = () => (projects.get(entry) ?? 0) !== mark
            try {
                const result = await commit(sessionID, entry, (view) => {
                    // Core stopped waiting and has projected this request: it was loaded with the row.
                    if (loaded()) return "request already loaded"
                    const notice = view.rows.find((row) => row.id === item.notice)
                    const author = view.rows.find((row) => row.id === item.row)
                    if (!notice || !author || notice.type !== "synthetic" || notice.userOnly) return "notice row absent"
                    if (notice.seq <= author.seq) return "notice precedes its row"
                    if (view.rows.some((row) => row.type === "assistant" && row.seq > notice.seq)) return "already read"
                    const applications = view.commits.filter((c) => c.authorKind === "tool-call" && c.authorMessageID === item.row)
                    if (!applications.some((c) => view.records.some((record) => record.createdSeq === c.revision)))
                        return "no application by its row"
                    if (view.records.some((record) => !record.retired && record.kind === "omit" && record.targets.includes(item.notice)))
                        return "already omitted"
                    return {
                        base: view.revision,
                        author: { kind: "preparation" },
                        records: [{
                            id: record,
                            kind: "omit",
                            intervals: [{ lo: notice.seq, hi: notice.seq }],
                            keep: [],
                            meta: { v: ICM_RECORD_META_VERSION, kind: "floor" } satisfies IcmRecordMeta,
                        }],
                    }
                })
                const ms = Math.round(now() - started)
                if (result.outcome === "committed") {
                    // A projection that began during the commit cannot prove which side of it Core loaded: restore.
                    withheld.set(entry, { record, notice: item.notice, revision: result.revision, ...(loaded() ? { presented: "before" as const } : {}) })
                    options.log(sessionID, "Post-application status withheld", { row: item.row, notice: item.notice, record, revision: result.revision, ms })
                    return "withheld"
                }
                options.log(sessionID, result.outcome === "kept" ? "Post-application status kept" : "Post-application status omission refused",
                    { row: item.row, notice: item.notice, ms, ...(result.outcome === "kept" ? { reason: result.reason } : { rejected: result.rejected }) })
                return result.outcome
            } catch (error) {
                options.log(sessionID, "Post-application status not withheld; the figure stands", {
                    notice: item.notice, error: String(error), ms: Math.round(now() - started) })
                return "failed"
            }
        },
    }
}
