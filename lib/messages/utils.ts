import { createHash } from "node:crypto"
import { isCompleteClosurePair } from "./closure-record"
import { isContextNoticeMessage, isNoticeMessage } from "./notice"
import { isMessageOutsideModelView } from "../shared-utils"
import { Logger } from "../logger"
import type { PresentationCoordinate, SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import { v2Turn } from "../host/v2/source"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { hostToolView } from "../host/tool-binding"
import {
    MESSAGE_REF_PATTERN_SOURCE,
    classifyCompoundRefFragment,
    isCanonicalMessageRef,
    parseCompoundRef as parseCompoundRefGrammar,
} from "../ref-grammar"

export const COMPRESS_SUMMARY_PREFIX = "[Compressed conversation block]\n\n"

const STABLE_ID_HASH_LENGTH = 16
/**
 * CP-040 §3.2.1 — the message-component production is sourced from `ref-grammar` so a widened ref
 * (`msg10000`) is stripped rather than left as visible `<icm-id>` markup in model-facing text. The
 * RegExp is constructed locally rather than imported as a shared object: this one carries `/g`, and
 * a shared `/g` instance would couple `lastIndex` across every module that scanned with it.
 */
const ICM_MESSAGE_ID_TAG_REGEX = new RegExp(
    `<icm-id>(?:${MESSAGE_REF_PATTERN_SOURCE}|b\\d+)</icm-id>`,
    "g",
)

/** Shared with v2's storage hook; exactly v1's strip grammar, not a new regex. */
export const stripIcmMessageIdTags = (text: string): string =>
    text.replace(ICM_MESSAGE_ID_TAG_REGEX, "")

export const generateStableId = (prefix: string, seed: string): string => {
    const hash = createHash("sha256").update(seed).digest("hex").slice(0, STABLE_ID_HASH_LENGTH)
    return `${prefix}_${hash}`
}

export const rejectsTextParts = (modelID: string): boolean => {
    const lowerModelID = modelID.toLowerCase()
    return lowerModelID.includes("claude")
}

export const createSyntheticUserMessage = (
    baseMessage: WithParts,
    content: string,
    variant?: string,
    stableSeed?: string,
): WithParts => {
    const userInfo = baseMessage.info as UserMessage
    const now = Date.now()
    const seed = stableSeed?.trim() || userInfo.id
    const messageId = generateStableId("msg_icm_summary", seed)
    const partId = generateStableId("prt_icm_summary", seed)

    return {
        info: {
            id: messageId,
            sessionID: userInfo.sessionID,
            role: "user" as const,
            agent: userInfo.agent,
            model: userInfo.model,
            time: { created: now },
            ...(variant !== undefined && { variant }),
        },
        parts: [
            {
                id: partId,
                sessionID: userInfo.sessionID,
                messageID: messageId,
                type: "text" as const,
                text: content,
                // M-3 (CP-ICM-injection-redesign): flag ICM-built user messages synthetic so
                // ICM selectors skip them (isIgnoredUserMessage) and core excludes them from
                // its "first real user message" logic. Synthetic text parts still serialize to
                // the model (core's own reminders use the same flag).
                synthetic: true,
            },
        ],
    }
}

// `createSyntheticTextPart` was retired by CP-038 §15 step 9. It was the shared ability to mint
// a presentation part from anywhere; that construction now lives inside
// `request-presentation.ts`, which is the only module permitted to add presentation bytes to a
// request. `generateStableId("prt_icm_text", seed)` above still supplies the deterministic part
// identity its callers computed, so tagged parts remain byte-stable across steps.

/**
 * Extracts a human-readable key from tool metadata for display purposes.
 */
export const extractParameterKey = (tool: string, parameters: any): string => {
    if (!parameters) return ""
    // P's label hunk completes the paired promote sourceTask.tool change; identity on v1.
    ;({ tool, parameters } = hostToolView(tool, parameters))

    if (tool === "read" && parameters.filePath) {
        const offset = parameters.offset
        const limit = parameters.limit
        if (offset !== undefined && limit !== undefined) {
            return `${parameters.filePath} (lines ${offset}-${offset + limit})`
        }
        if (offset !== undefined) {
            return `${parameters.filePath} (lines ${offset}+)`
        }
        if (limit !== undefined) {
            return `${parameters.filePath} (lines 0-${limit})`
        }
        return parameters.filePath
    }
    if ((tool === "write" || tool === "edit" || tool === "multiedit") && parameters.filePath) {
        return parameters.filePath
    }

    if (tool === "apply_patch" && typeof parameters.patchText === "string") {
        const pathRegex = /\*\*\* (?:Add|Delete|Update) File: ([^\n\r]+)/g
        const paths: string[] = []
        let match
        while ((match = pathRegex.exec(parameters.patchText)) !== null) {
            paths.push(match[1].trim())
        }
        if (paths.length > 0) {
            const uniquePaths = [...new Set(paths)]
            const count = uniquePaths.length
            const plural = count > 1 ? "s" : ""
            if (count === 1) return uniquePaths[0]
            if (count === 2) return uniquePaths.join(", ")
            return `${count} file${plural}: ${uniquePaths[0]}, ${uniquePaths[1]}...`
        }
        return "patch"
    }

    if (tool === "list") {
        return parameters.path || "(current directory)"
    }
    if (tool === "glob") {
        if (parameters.pattern) {
            const pathInfo = parameters.path ? ` in ${parameters.path}` : ""
            return `"${parameters.pattern}"${pathInfo}`
        }
        return "(unknown pattern)"
    }
    if (tool === "grep") {
        if (parameters.pattern) {
            const pathInfo = parameters.path ? ` in ${parameters.path}` : ""
            return `"${parameters.pattern}"${pathInfo}`
        }
        return "(unknown pattern)"
    }

    if (tool === "bash") {
        if (parameters.description) return parameters.description
        if (parameters.command) {
            return parameters.command.length > 50
                ? parameters.command.substring(0, 50) + "..."
                : parameters.command
        }
    }

    if (tool === "webfetch" && parameters.url) {
        return parameters.url
    }
    if (tool === "websearch" && parameters.query) {
        return `"${parameters.query}"`
    }
    if (tool === "codesearch" && parameters.query) {
        return `"${parameters.query}"`
    }

    if (tool === "todowrite") {
        return `${parameters.todos?.length || 0} todos`
    }
    if (tool === "todoread") {
        return "read todo list"
    }

    if (tool === "task" && parameters.description) {
        return parameters.description
    }
    if (tool === "skill" && parameters.name) {
        return parameters.name
    }

    if (tool === "lsp") {
        const op = parameters.operation || "lsp"
        const path = parameters.filePath || ""
        const line = parameters.line
        const char = parameters.character
        if (path && line !== undefined && char !== undefined) {
            return `${op} ${path}:${line}:${char}`
        }
        if (path) {
            return `${op} ${path}`
        }
        return op
    }

    if (tool === "question") {
        const questions = parameters.questions
        if (Array.isArray(questions) && questions.length > 0) {
            const headers = questions
                .map((q: any) => q.header || "")
                .filter(Boolean)
                .slice(0, 3)

            const count = questions.length
            const plural = count > 1 ? "s" : ""

            if (headers.length > 0) {
                const suffix = count > 3 ? ` (+${count - 3} more)` : ""
                return `${count} question${plural}: ${headers.join(", ")}${suffix}`
            }
            return `${count} question${plural}`
        }
        return "question"
    }

    const paramStr = JSON.stringify(parameters)
    if (paramStr === "{}" || paramStr === "[]" || paramStr === "null") {
        return ""
    }
    return paramStr.substring(0, 50)
}

export function buildToolIdList(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
    compressionOmittedMessageIds: ReadonlySet<string>,
): string[] {
    const toolIds: string[] = []
    for (const msg of messages) {
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }
    state.toolIdList = toolIds
    return toolIds
}

/**
 * The ICM-generated message-ID prefix. Every ICM-built user message is minted by
 * `createSyntheticUserMessage` above, whose ID is `generateStableId("msg_icm_summary", seed)`
 * — the single prefix across all three producers: compress-summary carriers
 * (`apply-management.ts`), U1 and U2 (`inject.ts`).
 */
const ICM_GENERATED_MESSAGE_ID_PREFIX = "msg_icm_summary"

/**
 * CP-037 §3.2 — is this a message ICM generated?
 *
 * Reads `info.id`, NOT parts, deliberately. Presentation parts carry `messageID: <the HOST's
 * id>`, so a parts-based ownership test would mistake a tagged host message for an ICM-owned
 * one, and an added tag could flip an all-synthetic callback's classification.
 *
 * A state-lookup form was rejected on a verified fact: U1/U2 are built per-transform and are
 * never recorded in state, so a predicate reading ICM state would classify an ICM notice as
 * user-authored — the exact failure that matters. CP-040 §3.1 withdrew the construction-time
 * `WeakSet` for that reason and a second one: six of the eight consumers ask this question
 * OUTSIDE the transform (`compress.ts` execute, `promote.ts`, `context.ts`, `sweep.ts`), over
 * independently-fetched arrays in which such a set is structurally empty. Only a predicate
 * carried BY THE MESSAGE ITSELF answers in transform, tool, and CLI scope alike.
 *
 * FORGEABLE — the residual is ACCEPTED, not closed. An earlier revision of this docblock said
 * the prefix was "non-forgeable in practice because host message IDs use OpenCode's own
 * scheme." That premise is FALSE: `MessageID` is validated by `Schema.isStartsWith("msg")`
 * only (`opencode_main/packages/opencode/src/session/schema.ts:10-15`) and OpenCode accepts
 * caller-supplied message IDs (`session/prompt.ts`), so a host-persisted message carrying a
 * well-formed `msg_icm_summary_*` ID IS classified ICM-owned. That outcome is pinned
 * POSITIVELY as a disclosed residual (CP-040 §10.1), never asserted away, and it falls inside
 * the cooperative-plugin trust boundary DD-10B already declares — the plugin chain, ACP, and a
 * public prompt caller with session access — so it admits no new class of trusted actor. The
 * prefix is exactly as strong as the ID generation it reads; no comment, prompt, notice, test
 * name, or result string may imply otherwise (CP-040 §3.1, §2583's blanket strike).
 */
export const isIcmGeneratedMessage = (message: WithParts): boolean =>
    typeof message.info?.id === "string" &&
    message.info.id.startsWith(ICM_GENERATED_MESSAGE_ID_PREFIX)

/**
 * Is this a user message ICM's remaining accounting consumers should NOT charge for?
 *
 * REDEFINED BY CP-040 §3.1, and the dropped clause is the CP's root repair (§0.2). This asked
 * *"is every part synthetic?"* and treated yes as *"this is ICM's own, skip it"* — a question
 * about AUTHORSHIP answered with a proxy for it. Async Task callbacks, auto-compaction
 * continuations, command summaries, shell wrappers and plan-exit acceptances are all
 * host-produced and all all-synthetic, so the proxy made ICM skip real host content everywhere
 * this was consulted. Ownership is now asked directly, via `isIcmGeneratedMessage`.
 *
 * MOVED BELOW `isIcmGeneratedMessage` rather than left in place: it now calls that predicate,
 * and a `const` arrow referenced above its own initializer is a temporal-dead-zone hazard the
 * moment anything evaluates it during module init. Its two siblings
 * (`isVisibleHostUserMessage`, `isUserAuthoredMessage`) already sit below for the same reason,
 * so the file now reads ownership-first, then the three predicates that consume it.
 *
 * WHAT THIS RETURNS, stated before what it is used for — because the two are not the same and an
 * earlier revision of this block conflated them. It answers *"should an ICM selector skip this
 * user message?"*, and it says SKIP in three cases: the message is ICM-generated, it holds no
 * parts, or every part is `.ignored`.
 *
 * SCOPE, after this lane. Two consumers remain, both ACCOUNTING sites inside an undo/restoration
 * charge asking a DIFFERENT question — *"would this message contribute tokens to the next
 * request?"* (`apply-management.ts`, `journal-reconciliation.ts`). The two questions agree on the
 * last two branches and on host callbacks: a host callback's synthetic parts DO serialize to the
 * model, so it genuinely contributes those tokens and must be charged, and the redefinition is
 * what gives these sites that answer.
 *
 * THEY DISAGREE ON THE FIRST BRANCH, and the disagreement is real rather than pedantic. ICM's own
 * U1/U2 messages DO contribute tokens to the next request, and this function returns skip for
 * them — so read as an answer to the accounting question, that branch is simply wrong.
 *
 * It is nonetheless INERT AT BOTH SITES, by construction rather than by luck: each resolves its
 * message through `raw.messagesById.get(...)` and `continue`s when absent, and ICM's messages are
 * transform-time injections that never reach raw storage. The ICM branch is therefore unreachable
 * from either caller, and both compute the right charge.
 *
 * WHAT THAT COSTS A FUTURE READER, which is the whole reason this is written out: a THIRD
 * consumer added over a transform-time array — where ICM's own messages ARE present — would
 * inherit the wrong answer silently, because the structural predicate stands in for a semantic
 * question it only accidentally matches here. Such a consumer needs an explicit
 * contributes-tokens test, not this one. Neither existing site needs substituting; either would
 * compute the identical result by a longer route (§4.1's note on the two unlisted invocations).
 *
 * NO LONGER a turn selector's predicate: `getLastUserMessage` was routed to
 * `isIcmTurnBoundaryMessage` in the same commit, deliberately and atomically, because this
 * function's widening would otherwise have widened all three CP-037 current-turn guards through
 * it as a side effect. The guards were moved to `getInstructionBeingExecuted` first.
 *
 * Function-level only, as before: it sets no flag and changes no serialization.
 */
export const isIgnoredUserMessage = (message: WithParts): boolean => {
    if (isIcmGeneratedMessage(message)) {
        return true
    }
    const parts = Array.isArray(message.parts) ? message.parts : []
    if (parts.length === 0) {
        return true
    }
    return parts.every((part: any) => part.ignored)
}

/**
 * CP-040 §3.1 — the class ICM must SEE: a user-role message that ICM did not build and that
 * carries at least one part not marked `.ignored`.
 *
 * It deliberately neither requires nor excludes `.synthetic`. That single omission is CP-040's
 * root repair (§0.2): `isIgnoredUserMessage` asks *"is every part synthetic?"* and treats yes as
 * *"this is ICM's own, skip it"*, which is a question about AUTHORSHIP answered with a proxy for
 * it. Async Task callbacks, auto-compaction continuations, command summaries, shell wrappers and
 * plan-exit acceptances are all host-produced and all all-synthetic, so ICM has been skipping
 * real host content everywhere this predicate is consulted — not protecting it, unable to see it.
 * Ownership is now asked directly, via `isIcmGeneratedMessage`.
 *
 * NOT the same class as `isUserAuthoredMessage` below, and the difference is the point: this one
 * says the model PAYS for the message, that one says a human WROTE something in it. A host
 * continuation is visible (bytes on the wire) but not authored (no instruction to protect). Using
 * either as a proxy for the other is the conflation §3.1 forecloses.
 *
 * Empty and all-ignored messages stay excluded under their own clauses — `[].some()` is false, so
 * no separate length guard is needed.
 */
export const isVisibleHostUserMessage = (message: WithParts): boolean => {
    if (message.info.role !== "user") return false
    if (isIcmGeneratedMessage(message)) return false
    const parts = Array.isArray(message.parts) ? message.parts : []
    return parts.some((part: any) => !part.ignored)
}

/**
 * CP-ctx-064 / CP-ctx-082 C1 — a STORED-ONLY row: a stored user message ICM did not build that
 * holds no part not marked `.ignored` (an empty one included, since `[].some()` is false).
 *
 * On the v1 line the host stores it and never sends it, ICM gives it no `<icm-id>` tag, yet ICM
 * still numbers it, and every operator receipt ICM posts (`ui/notification.ts::sendIgnoredMessage`)
 * is one. ON THIS LINE THE CLASS IS EMPTY FOR NATIVE v2 HISTORIES (CP-ctx-082 §4.2): that same call
 * reaches `host/v2/activation-services.ts`, which writes a Q-AT user-only note (or, on an older
 * Core, an operator report) rather than a user row; model views exclude notes at the handover seam
 * (`host/v2/handover.ts`). An imported ignored-only v1 row arrives from Core as one synthetic,
 * non-ignored text part (`host/v2/evidence.ts`). The predicate and its readers are kept as on the v1 line so the
 * resolver logic stays shared (DD-5). The class is structural: no producer is named and no receipt
 * text is matched (DD-6).
 *
 * ONE HOME, two readers: `observation-spine.ts` derives `storedOnlyUser` from it, and
 * `compress-utils.ts::resolveBoundaryIds` walks a compress boundary inward past a run of such rows.
 * Among user rows it is exactly the complement of `isVisibleHostUserMessage` minus ICM's own
 * messages, which is why compress's range selector already skips every such row.
 */
export const isStoredOnlyUserRow = (message: WithParts): boolean => {
    if (message.info.role !== "user") return false
    if (isIcmGeneratedMessage(message)) return false
    const parts = Array.isArray(message.parts) ? message.parts : []
    return !parts.some((part: any) => !part.ignored)
}

/**
 * CP-040 §3.1 / DD-7 — is this a host prompt ICM may treat as the CURRENT TURN?
 *
 * A STRUCTURAL rule, deliberately carrying no persistence qualifier: visibility plus the
 * session/agent/model fields OpenCode stores on a message that drives a prompt.
 *
 * VERIFIED AT SOURCE rather than inferred (OpenCode `d8c23abcb`). **TEN** sites persist a
 * `SessionV1.User` — an earlier revision of this docblock said five, and undercounting them is
 * what let the closure-record defect below hide. Eight ORIGINATE a field-set in-tree: the
 * ordinary prompt (`session/prompt.ts:1218`), the task-summary continuation (`:938`), the "tool
 * executed by the user" wrapper (`:997`), the plan-exit acceptance (`tool/plan.ts:53`), the
 * frozen-pair reconstruction (`session/closure/record.ts:105`), and three compaction records
 * (`session/compaction.ts:518-528,567-574,614-621`). Two are INGRESSES that write a field-set
 * decided elsewhere: fork replication (`session/session.ts:982-987`, which spreads `...msg.info`
 * and so mints no literal `role`) and session import (`cli/cmd/import.ts:202-205,231-258`, a
 * decoded external payload inserted straight into the table). A constructor-shaped search finds
 * neither ingress, which is precisely how a census drawn that way comes up short.
 *
 * THE FOUR-FIELD REQUIREMENT ITSELF RETIRES POSITIVELY, so only the comment was ever wrong: no
 * producer omits any of the four fields, measured across the persisted corpus at 28,891/28,891
 * user messages passing with zero failures, with per-field counts run as same-query positive
 * controls (CP-040 DD-7 carries the query and its provenance). The enumeration is context; the
 * measurement is the warrant.
 *
 * That is why this tests agent/model and NOT tools/system/format: the latter would exclude nine
 * of the ten — exactly the host-synthetic continuations DD-7 exists to admit, and the ones whose
 * absence produced the dormancy bug (§0.3), where a compacted view holding only a host
 * continuation left ICM with no current turn and it exited before doing anything.
 *
 * EXCLUDES A COMPLETE BRANCH-CLOSURE RECORD, and the host says why. A closure record supplies all
 * four fields, carries an ordinary host message ID, and holds a synthetic-but-not-ignored part,
 * so it passes visibility and the field test in full — yet it is not an operational turn: the
 * closure writer publishes a frozen message/part pair and never starts a provider turn.
 * `MessageV2.latest()` excludes it from the host's OWN notion of the latest user message
 * (`session/message-v2.ts:709`), and so does every other host site that selects a latest/current
 * user message — `revert.ts:63`, `prompt.ts:1156`, `compaction.ts:282,401`,
 * `cli/cmd/run/session.shared.ts:137`, `handlers/session.ts:333` (which does exactly what this
 * function does: findLast a user message, not a closure pair, then read `.info.agent`), and
 * `tui/util/closure-record.ts:12`. `filterCompacted` retains closure records in the request view,
 * so they are present here to be selected. Before DR-1 this was unreachable: the old
 * `!isIgnoredUserMessage` selector rejected all-synthetic messages, and a complete pair is
 * all-synthetic BY CONSTRUCTION (the host requires `parts.length === 1` and `synthetic === true`),
 * so widening to visibility is what exposed it. The gate is replicated, not imported, and matches
 * the host's strictness exactly — see `closure-record.ts` for both reasons.
 *
 * Corroboration that this is the host's own marker, not a convention invented here:
 * `tool/plan.ts:49` finds the last real user message with
 * `messages.findLast((item) => item.info.role === "user" && item.info.model)`.
 *
 * The `isVisibleHostUserMessage` conjunct is load-bearing, not decoration:
 * `createSyntheticUserMessage` COPIES `agent` and `model` from its base message, so ICM's own
 * U1/U2 and summary carriers would satisfy the field test on their own. Ownership has to be
 * excluded explicitly or ICM would select its own injection as the turn.
 *
 * EXCLUDES A STORED NOTICE (CP-ctx-065 §4.3, §4.5), for the same structural reason as the
 * closure record: the host copies `agent` and `model` onto a notice record so it is a valid
 * message, so it passes the field test in full, and it is not a turn. The MARKER governs, never
 * the part flags: ICM adds a non-synthetic `<icm-id>` part to the outgoing request, so a test on
 * parts would read a tagged notice differently from a stored one. A notice stays visible host
 * content (`isVisibleHostUserMessage` still admits it), so it keeps its number, its tag, its
 * accounting and its place in compress ranges.
 */
export const isIcmTurnBoundaryMessage = (message: WithParts): boolean => {
    if (!isVisibleHostUserMessage(message)) return false
    // Ambient closure evidence, not an operational turn. Placed HERE and nowhere else:
    // `isVisibleHostUserMessage` must keep admitting the record, because the model pays for its
    // bytes and it has to stay reachable for accounting and compress ranges.
    if (isCompleteClosurePair(message)) return false
    // A stored notice reports or holds context; it never starts a turn (CP-ctx-065 §4.5).
    if (isNoticeMessage(message)) return false
    if (message.host) return v2Turn(message)
    const info = message.info as any
    const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.length > 0
    return (
        nonEmpty(info.sessionID) &&
        nonEmpty(info.agent) &&
        !!info.model &&
        nonEmpty(info.model.providerID) &&
        nonEmpty(info.model.modelID)
    )
}

/**
 * CP-037 §3.2 — the class CP-037 reaches: a user-role message carrying at least one part that
 * is neither `.ignored` nor `.synthetic`. Stated POSITIVELY, so the class is defined by what it
 * is rather than by what it is not.
 *
 * It is NARROWER than `!isIgnoredUserMessage(message)`, not its exact negation. That function
 * asks whether EVERY part is ignored or EVERY part is synthetic; a message mixing
 * ignored-but-not-synthetic parts with synthetic-but-not-ignored parts is "not ignored" there
 * while failing here. The difference is deliberate: such a message carries no live authored
 * part. (CP-037 §3.2 calls this the "precise negation"; it is not, and the narrower reading is
 * the one implemented and pinned.)
 *
 * Residual error direction is OVER-inclusion — unflagged machine text scoring as authored —
 * which for a protective class is the safe direction: the cost is one needless scrutiny
 * decision, against silent erasure of an instruction in the other direction.
 *
 * It deliberately INCLUDES agent-authored delegation prompts in child sessions. That is
 * correct, not incidental: in a child session the delegation prompt is the operative charter,
 * and protecting it by default stops a subagent compressing away its own mandate.
 *
 * EXCLUDES EVERY STORED NOTICE, by its marker (CP-ctx-065 §4.3 "Management"). No notice is
 * authored, so none is the instruction being executed or the session's first authored text. A
 * stored notice's one part is synthetic and already fails the part test; the marker clause keeps
 * that true for a TAGGED notice, whose request-time `<icm-id>` part is not synthetic.
 *
 * This class no longer answers the protection question on its own: SAMS's stored session-start
 * state (a `"context"` notice) is held as a user message is, but is not authored. The compress
 * hold and the promotion grant ask `isProtectedUserMessage` below; instruction selection and the
 * fixed tier's first-user endpoint keep asking this one.
 */
export const isUserAuthoredMessage = (message: WithParts): boolean => {
    if (message.info.role !== "user") return false
    if (isIcmGeneratedMessage(message)) return false
    if (isNoticeMessage(message)) return false
    if (message.host && message.host.row.type === "skill") return true
    const parts = Array.isArray(message.parts) ? message.parts : []
    // `[].some()` is false, so an empty message needs no separate length guard.
    return parts.some((part: any) => !part.ignored && !part.synthetic)
}

/**
 * CP-ctx-065 §4.3 / P24 — the class `protectedUserMessages` holds: user-authored messages, plus
 * stored notices whose marker `kind` is `"context"` (today only SAMS's session-start state).
 *
 * SEPARATE FROM AUTHORSHIP ON PURPOSE. One predicate used to answer three questions — which
 * messages compress holds unless promoted, which message is the instruction being executed, and
 * where the first user message's authored text ends for the fixed tier. Widening
 * `isUserAuthoredMessage` to the context notice would make standing state selectable as an
 * instruction and as the first authored text; leaving it unchanged would leave that state
 * unprotected. So this predicate serves the compress hold (`compress.ts`) and the whole-message
 * promotion grant (`promote.ts`) ONLY.
 *
 * An `"event"` notice is never held: it is ordinary history. The marker's `kind` carries the
 * distinction, so ICM names no producer. Protection is the same soft protection a user message
 * has — compressible after a deliberate promotion, never hard-protected.
 */
export const isProtectedUserMessage = (message: WithParts): boolean =>
    isUserAuthoredMessage(message) ||
    (message.info.role === "user" && !isIcmGeneratedMessage(message) &&
        (isContextNoticeMessage(message) ||
            (message.host?.row.type === "synthetic" &&
                Array.isArray((message.host.row.metadata?.instruction as any)?.paths))))

/**
 * CP-040 §4.1 — the GUARD-SCOPED selector: which message is *the instruction being executed*?
 *
 * NAMED FOR THE QUESTION IT ANSWERS, not for how it scans. "The last user message" is a
 * different question with a different answer, and the whole defect this repairs came from one
 * function being asked both. `getLastUserMessage` answers *"which host prompt may ICM treat as
 * the current turn?"* — needed by its ~11 consumers for session/model/tokenizer selection, U1/U2
 * and summary base capture, Tier-3 sunset timing and origin attribution, and widened under DR-1
 * so a host continuation still yields a turn (the dormancy fix). This one answers *"where is the
 * instruction the agent is executing right now?"*, which is what the CP-037 current-turn guards
 * govern. The two coincided only while every host-synthetic class was skipped; CP-040 delivers
 * async task returns into the last user-role POSITION and ends the coincidence.
 *
 * AUTHORSHIP IS THE GOVERNING PROPERTY; position was a coincidence. User ruling 2026-08-26: a
 * delivered async task return is *"important, which is why [it is] protected and require[s]
 * promotion, but [it is] not user direction/instruction."* Task returns take their protection
 * from the protected-tool-output regime — protected by default, manageable by an explicit
 * promotion act. That is a DIFFERENT regime from the current-turn guard, which protects the
 * instruction being executed. Conflating the two is what produced the defect.
 *
 * This RESTORES CP-037 §3.4 rather than changing it. §3.4's contract is semantic — "the user
 * message *being executed*" — and its "latest genuine user message" wording named a positional
 * implementation of it. CP-040 falsifies the proxy, not the contract.
 *
 * CONTAINMENT, not identity, is the relation this must keep with compress's range filter:
 *
 *     isUserAuthoredMessage(m)  ⟹  isVisibleHostUserMessage(m)
 *
 * It holds by construction here — a part that is neither ignored nor synthetic is a part that is
 * not ignored — and it is what makes a guard refusal actionable: anything this selects is a
 * message `resolveRange` admits, so the range the agent is told to end before is a range it can
 * name. CP-037's A-10 recorded the older relation ("`getLastUserMessage` and `resolveRange` keyed
 * identically") and warned it could break "with no test naming the relationship"; it DID break
 * when lane 4a routed `resolveRange` to `isVisibleHostUserMessage` alone. Identity was the
 * mechanism, containment is the goal, and the invariant is now pinned by test rather than left
 * implicit.
 *
 * WHY A SECOND SELECTOR RATHER THAN NARROWING THE SHARED ONE: narrowing `getLastUserMessage`
 * globally would re-break the dormancy fix (§0.3), where a compacted view holding only a host
 * continuation must still yield a turn. Precedent for a purpose-scoped selector is `sweep.ts`'s
 * local `findLastUserMessageIndex`; this one is single-homed here instead of at a site because it
 * has three consumers — `promote.ts` (C-2), `compress.ts` (C-4) and `staged-queue.ts` (B-1) — and
 * it is homed beside its predicate deliberately: a selector defined away from the predicate it
 * selects on is how the two drift apart.
 *
 * NULL means no authored instruction is present, and the guards correctly stand down: there is
 * nothing to refuse on behalf of. That is reachable — a compacted view, or a child session
 * opened by a host continuation — and it is not a degraded case.
 *
 * RESIDUAL, disclosed rather than designed around: a host producer emitting a genuine
 * instruction with no clean part would not be selected. The only such class found is a persisted
 * mixed-flag message (≥1 ignored non-synthetic part, ≥1 synthetic non-ignored directive part, no
 * clean part) reachable on OpenCode's `experimentalPlanMode` branch — 0 instances in 28,848
 * persisted user messages, against same-query positive controls of 1,461 all-synthetic and 8,741
 * all-ignored. That class is already unprotected by C-3 and B-1, so aligning C-4 is a
 * consistency gain. If one is ever observed in production, this gains an explicit disjunct.
 */
export const getInstructionBeingExecuted = (messages: WithParts[]): WithParts | null => {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (isUserAuthoredMessage(messages[i])) return messages[i]
    }
    return null
}

/**
 * CP-037 §3.3 — the promotion grant's message-key variant.
 *
 * The grant is ONE datum (`state.promotedCallIds`; CP-038 RA-1 — "no second store, no parallel
 * grant"). A message grant is a namespaced key INSIDE it, never a parallel set, so CP-037 adds
 * no state field, no initialization, and no clear site: the four existing clear sites
 * (`state.ts` resetSessionState, `phase-lifecycle.ts` exitManagementPhase, `reset.ts`
 * handleReset, `state/utils.ts` resetOnCompaction) already clear it. Under one datum the
 * "missed a clear site leaks promotion" defect class is unrepresentable.
 *
 * The namespace is free and the variant is inert at the grant's existing readers: no callID or
 * message ID in this codebase begins with `msg:`, all four protected-tool bypass reads ask
 * `.has(<a raw callID>)`, and nothing iterates the grant.
 */
const MESSAGE_GRANT_KEY_PREFIX = "msg:"

export const messageGrantKey = (rawMessageId: string): string =>
    `${MESSAGE_GRANT_KEY_PREFIX}${rawMessageId}`

/**
 * CP-033 §4.1 — the promotion grant's compressed-block variant.
 *
 * Co-homed with `messageGrantKey` deliberately: that adjacency IS the design, not tidiness
 * (SAMS `context-management:1019`). The grant is ONE datum, so every key class inside it must
 * be minted from ONE site. Two independently-authored prefixes in a shared `Set<string>` is
 * how a collision becomes creatable, and nothing downstream could detect one: the protected
 * bypass reads all ask `.has(<a raw callID>)` and NOTHING iterates the grant, so a colliding
 * key is silently indistinguishable from a legitimate one. Whichever class is added next
 * belongs here too.
 *
 * The namespace is free, verified the same way CP-037 verified `msg:`: `block:` occurs nowhere
 * in this codebase as a string VALUE — every textual hit is prose or a `block: ActivityBlock`
 * property name — so the variant is inert at the grant's existing readers.
 *
 * A promoted block never enters `manageableIdMap`, which is compound-ref-keyed and built only
 * from tool parameters, so extract-distill cannot resolve one. That is not an omission: a
 * block has no extract-distill reach to grant (§2.3).
 */
const BLOCK_GRANT_KEY_PREFIX = "block:"

export const blockGrantKey = (blockId: number): string => `${BLOCK_GRANT_KEY_PREFIX}${blockId}`

/**
 * CP-040 §4.4 — the promotion grant's async-callback-region variant.
 *
 * Minted HERE because the two docblocks above say the next class belongs here, and that
 * instruction is the design rather than tidiness (SAMS `context-management:1019`). Three
 * prefixes now share one `Set<string>`; a fourth authored anywhere else is how a collision
 * becomes creatable, and NOTHING iterates the grant, so nothing downstream could detect one.
 *
 * KEYED OVER DURABLE IDENTITY, NEVER THE RENDERED LABEL. The components are the host's own
 * `msg_…`/`prt_…` IDs plus the region tag — never `msgNNNN`. Per §3.3 a message ref is a
 * session-local rendered label that is re-derived on resume and rebuilt wholesale by a fork,
 * so a grant keyed on one would silently point at a different target after either event.
 *
 * WHY THREE FIELDS WHEN TWO WOULD BE UNIQUE. `parentMessageId + partId` already identifies the
 * target: a classified callback exposes exactly ONE region, because the two-region shape (an
 * `error`/`cancelled` envelope carrying `task_prior_output`) is DECLINED and never classified
 * (§4.3). The region is carried anyway for the three reasons §3.3 gives — it keeps the key
 * self-describing for journal replay and diagnostics, it keeps the shape uniform should a class
 * with several regions ever arrive, and it costs nothing — and explicitly NOT because
 * uniqueness depends on it. §3.3 states this exactly, because an earlier revision overstated it
 * as a silent-corruption defect.
 *
 * THE JOIN IS LENGTH-PREFIXED, AND THAT IS WHAT MAKES IT INJECTIVE. An earlier revision joined
 * the three fields with a bare `:` and argued the join was unambiguous because "host identifiers
 * are colon-free". That premise is FALSE at its source: `generateID` validates a caller-supplied
 * ID by PREFIX ALONE — `if (!given.startsWith(prefixes[prefix])) throw` — then returns it
 * unchanged, with no charset constraint anywhere on the path (`packages/core/src/id/id.ts:24-33`),
 * and the CLI import path persists such IDs verbatim. A `msg_…`/`prt_…` ID may therefore
 * contain `:`, and under the bare join `("msg_a", "prt_x:prt_y", t)` and `("msg_a:prt_x",
 * "prt_y", t)` produced ONE string — so promoting one callback silently released a DIFFERENT
 * callback's Task hold at the `compress.ts` grant read. Non-injectivity here is not a hygiene
 * concern; it is an authority leak across the one datum every key class shares.
 *
 * Each variable-width field is therefore emitted as `<decimal length>:<field>`. Recovering the
 * triple needs no assumption about what a field contains: the first `:` after the prefix
 * terminates a digits-only length token, the next exactly-that-many characters are the field
 * whatever they hold, the character after it is the literal separator, and the argument repeats.
 * Distinct triples cannot collapse onto one string. This is deliberately stronger than escaping
 * `:` or than choosing a delimiter no ID can contain: BOTH of those need a charset invariant,
 * and the finding above is precisely that the host guarantees none.
 *
 * The region tag stays unlengthed as the trailing remainder — a final field needs no delimiter,
 * and leaving the one human-meaningful component plain keeps the key legible in a debug dump.
 * Its own grammar (`ref-grammar.ts` `REGION_TAG_REGEX`) does exclude `:`, but nothing here rests
 * on that any more. Pinned by test rather than left to inspection — nothing reads the key back,
 * so an ambiguity here would surface only as one promotion silently granting a different target,
 * which no downstream check could catch.
 *
 * The namespace is free, verified the way CP-037 verified `msg:` and CP-033 verified `block:`:
 * a case-insensitive sweep of `lib/` and `tests/` for `region:` returns only prose — a docblock
 * sentence and a test comment — with `block:` run through the same instrument as a positive
 * control returning real values. The variant is therefore inert at the grant's existing
 * readers, all four of which ask `.has(<a raw callID>)`.
 */
const REGION_GRANT_KEY_PREFIX = "region:"

export const regionGrantKey = (
    rawMessageId: string,
    rawPartId: string,
    regionTag: string,
): string =>
    `${REGION_GRANT_KEY_PREFIX}${rawMessageId.length}:${rawMessageId}:${rawPartId.length}:${rawPartId}:${regionTag}`

export const findMessageIndex = (messages: WithParts[], messageId: string): number => {
    return messages.findIndex((msg) => msg.info.id === messageId)
}

/*
 * `extractFragment` WAS HERE, AND ITS REMOVAL IS D-11's REPAIR RATHER THAN A CLEANUP.
 *
 * It took `length` characters after a known provider prefix, or the LAST `length` characters when
 * no prefix matched, and callers passed `8` to re-mint on a collision. Three rules for one thing:
 * a fallback sequence that stopped at eight, so two outputs sharing eight characters silently
 * overwrote one another's binding — and, because the suffix branch and the prefix branch produce
 * unrelated strings, a ref displayed at six could not be resolved by typing seven.
 *
 * KEEPING IT AS A HELPER WOULD HAVE LEFT THE RETIRED RULE WRITABLE. Its replacement lives in
 * `ref-grammar` beside the production it must agree with: `stripCallIdPrefix` for the prefix half
 * that survives, `mintCallIdFragment` for the mint, `resolveCallIdFragment` for tolerant
 * resolution. A site that wants "six characters of a CallID" now has to say which message's
 * outputs it means, which is the question the old signature let callers skip.
 */

/**
 * Parse a compound ref into its components: `msgNNNN-<fragment>`.
 *
 * CP-040 §3.2 — BOTH halves moved onto `ref-grammar`'s productions, and each move fixed a real
 * mismatch rather than tidying one:
 *
 *  - the MESSAGE component was an independent `msg\d{4,5}`, broader than the `msg\d{4}` allocation
 *    could ever produce and narrower than the widened scheme now allocates. It is now the canonical
 *    grammar, so over-padded `msg00042` is rejected rather than silently resolving; and
 *  - the FRAGMENT was `[a-zA-Z0-9]{6,8}`, which rejects BOTH exposed region tags — `task_result` is
 *    eleven characters and `task_error` ten, each carrying an underscore, so each failed on two
 *    independent counts. It is now one production holding two DISJOINT alternatives (a minted
 *    CallID fragment, or a region tag), never one loosened character class: the disjointness is the
 *    property, and merging the alternatives is what would destroy it.
 *
 * D-11 LATER REMOVED THE CallID ALTERNATIVE'S CEILING (`{6,8}` → `{6,}`), which retires the LENGTH
 * half of the "two independent counts" above. The character class still carries disjointness on
 * its own — an exposed tag's underscore can never satisfy `[a-zA-Z0-9]` — but a reader reasoning
 * from length alone is now reasoning from a repealed premise.
 */
export function parseCompoundRef(ref: string): { messageRef: string; fragment: string } | null {
    return parseCompoundRefGrammar(ref)
}

/**
 * Check if a string is a valid compound ref format.
 */
export function isCompoundRef(ref: string): boolean {
    return parseCompoundRefGrammar(ref) !== null
}

/**
 * Which alternative is this compound ref's fragment drawn from — a minted CallID fragment, or an
 * exposed region tag naming an interior of the message's body (§3.2)?
 *
 * Returns null for a ref that is not a compound ref at all. Callers use this to DISPATCH, never to
 * decide membership: that a fragment has the shape of a region tag says nothing about whether the
 * named message exposes that region, which is resolution's job and produces its own distinct
 * teaching rejection.
 */
export function compoundRefFragmentKind(ref: string): "call-id" | "region" | null {
    const parsed = parseCompoundRefGrammar(ref)
    return parsed === null ? null : classifyCompoundRefFragment(parsed.fragment)
}

/**
 * CP-ctx-047 §3.6 — capture THE one presented-order coordinate for this transform.
 *
 * Called once per transform, at the pipeline point §2.1 fixes the observation on: after management
 * and overflow have had their say, immediately before injection appends this request's carriers.
 * That is the array the model actually receives, and it is the only array a position percentile
 * may be measured against.
 *
 * Unconditional by design. Gating this on the management phase would leave `icm-cmd promote`
 * reading a work-phase coordinate on the first step after `icm-cmd init-management` opens a phase
 * out of band — a reachable ordering, since the CLI runs between transforms, not inside one.
 */
export function capturePresentationCoordinate(state: SessionState, messages: WithParts[]): void {
    const indexById = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) indexById.set(messages[i].info.id, i)
    state.presentationCoordinate = {
        transformGeneration: state.transformGeneration,
        indexById,
        total: messages.length,
    }
}

/**
 * CP-ctx-047 §3.6 — the single staleness gate, and the only home of the invalidation rule.
 *
 * A coordinate is current when the transform that captured it is the most recent one to have run.
 * `transformGeneration` advances at the top of every transform while the capture happens just
 * before injection, so a coordinate whose generation is behind was produced by a transform that
 * aborted before presenting, or belongs to a transcript this process no longer holds.
 *
 * Returning `null` rather than a best-effort value is the point: §3.6 forbids reporting a
 * different number under the same label, so an unusable coordinate must be visible as absent to
 * every caller instead of quietly degrading into one.
 */
export function currentPresentationCoordinate(state: SessionState): PresentationCoordinate | null {
    const coordinate = state.presentationCoordinate
    if (!coordinate) return null
    return coordinate.transformGeneration === state.transformGeneration ? coordinate : null
}

/**
 * Format a continuous context-depth position hint for a manageable ref (F3a,
 * CP-ICM-cache-aware-operations). Renders the item's message position in the CURRENT context as a
 * percentile — a LOCATOR, not a price. CP-ctx-066 retired its use as a cost signal; grounding
 * §6.6 holds the measured routes and limits.
 * Message-index proxy BY DESIGN (per-output `tokenCount` is not cumulative
 * byte position). Inform-only — never gates eligibility. Returns "" when positionHints is off (no
 * banding, no reordering — D2).
 *
 * CP-ctx-047 §3.6 — the ordinal comes from the stored coordinate, NOT from an array the caller
 * hands in. The array parameter is REMOVED rather than merely left unused: the two callers hold
 * different arrays — the list render runs inside the transform and sees the presented one, while
 * `icm-cmd promote` runs out of band over raw IPC-fetched messages — and for as long as the helper
 * accepted an array, passing the wrong one was both possible and silent. It is now unwritable.
 *
 * An unavailable position renders NOTHING, on every caller and every branch. A disclosing form
 * (" (pos unavailable)") was implemented first and reviewed out — user ruling 2026-09-10, "pos
 * unavailable seems uncalled for" — so the `whenUnavailable` parameter is REMOVED rather than
 * defaulted: a single live value is not a choice, and leaving the knob would invite a second
 * disclosing caller. What §3.6 forbids is reporting a DIFFERENT number under the same label, which
 * neither omission nor the withdrawn disclosure did. If field use ever shows the slot must be
 * represented, the ruled form is `-`, not prose — it matches the `pos N%` schema and the topology
 * grid's dash for a cell with nothing to report.
 */
export function formatPositionHint(
    compoundRef: string,
    state: SessionState,
    config: PluginConfig,
): string {
    if (!config.contextAwareness.positionHints) return ""
    const parsed = parseCompoundRef(compoundRef)
    if (!parsed) return ""
    const rawId = state.messageRefs.byRef.get(parsed.messageRef)
    if (rawId === undefined) return ""
    // Every early return here renders nothing. They are different facts — an unresolvable ref names
    // nothing in this session, while a missing coordinate means no current transform captured one —
    // but the hint is inform-only, so none of them earns a distinct spelling on the line.
    const coordinate = currentPresentationCoordinate(state)
    if (!coordinate) return ""
    const idx = coordinate.indexById.get(rawId)
    if (idx === undefined) return ""
    const denom = Math.max(1, coordinate.total - 1)
    return ` (pos ~${Math.round((idx / denom) * 100)}%)`
}

/**
 * Check if a string is a message-level ref (msgNNNN without fragment).
 *
 * CP-040 §3.2.1 — delegates to the canonical grammar. Two spellings change disposition, both
 * deliberately: `msg100000` is now ACCEPTED (the width widens on crossing) and `msg00042` is now
 * REJECTED (a non-canonical over-padded spelling of `msg0042`, refused rather than normalized so a
 * malformed agent-supplied ref fails visibly instead of resolving to a message it did not name).
 */
export function isMessageRef(ref: string): boolean {
    return isCanonicalMessageRef(ref)
}

/**
 * CP-033 §4.1 — a canonical compressed-block ref: lower-case `b`, a positive integer, no
 * leading zero.
 *
 * `B3`, `b03`, `b0` and `b3x` are REJECTED rather than normalized, and that is deliberate.
 * The agent already reads exactly one block form — `(bN)` in compress summaries — so the form
 * it types as an argument should be that same one form. Accepting variants would mint a second
 * spelling for one object, which is what the addressing model rejected `aN` for (CP-040).
 *
 * `bN` cannot collide with `msgNNNN` or a compound ref, so this adds no parser-order
 * constraint to the promote dispatch.
 */
export function isBlockRef(ref: string): boolean {
    return /^b[1-9]\d*$/.test(ref)
}

/**
 * Parse a canonical block ref to its numeric ID, or null.
 *
 * The safe-integer guard is not redundant with `isBlockRef`: `b99999999999999999999` passes
 * the shape test and yields 1e20, which cannot address a record and would fail as a Map key
 * far from here, if at all. Same disposition `assignLegacyBlockIds` takes on an unusable ID.
 */
export function parseBlockRef(ref: string): number | null {
    if (!isBlockRef(ref)) return null
    const id = Number(ref.slice(1))
    return Number.isSafeInteger(id) ? id : null
}

/**
 * Strip hallucinated ICM tags from assistant message text and tool outputs.
 *
 * Models sometimes echo injected <icm-id> tags in their own output. Without
 * stripping, the hallucinated tag persists in context and reinforces the
 * pattern on subsequent turns. Runs early in the message transform pipeline
 * to clean history before it's sent back to the API.
 */
export const stripHallucinations = (messages: WithParts[], declare?: import("../request-context").PresentationDeclare): void => {
    for (const message of messages) {
        for (const part of message.parts) {
            if (part.type === "text" && typeof part.text === "string") {
                const clean = stripIcmMessageIdTags(part.text)
                if (clean !== part.text) declare?.([part.id])
                part.text = clean
            }

            if (
                part.type === "tool" &&
                part.state?.status === "completed" &&
                typeof part.state.output === "string"
            ) {
                const clean = stripIcmMessageIdTags(part.state.output)
                if (clean !== part.state.output) declare?.([part.id])
                part.state.output = clean
            }
        }
    }
}
