import type { Session } from "@opencode/schema/session"
import type { PluginConfig } from "../../config"
import { MESSAGE_REF_MIN_WIDTH } from "../../ref-grammar"
import type { ContextDomain, LabelTemplate, View, CommitResult } from "./owner-contract"
import { createHash } from "node:crypto"
import { stableCanonicalJson } from "../../state/fingerprints"
import { encodeIcmV2StateForSession, assertIcmReady } from "./state-commit"
import { decodeIcmV2State, type IcmV2State } from "./state"
import type { IcmV2SessionState } from "./session-state"
import { observeAccountingTemplate } from "./accounting-facts"

/** Core owns numbering, placement and presentation stripping. ICM supplies only
 * its grammar and configuration. In particular deny disables emission, not stripping. */
export function icmLabelTemplate(config: Pick<PluginConfig, "tools">): LabelTemplate {
    return {
        separator: "\n", open: "<icm-id>", prefix: "msg", blockPrefix: "b",
        minDigits: MESSAGE_REF_MIN_WIDTH, close: "</icm-id>",
        emit: config.tools.compress.permission !== "deny",
    }
}

export function sameLabelTemplate(a: LabelTemplate | null, b: LabelTemplate): boolean {
    return a !== null && a.separator === b.separator && a.open === b.open &&
        a.prefix === b.prefix && a.blockPrefix === b.blockPrefix &&
        a.minDigits === b.minDigits && a.close === b.close && a.emit === b.emit
}

export const labelTemplateHash = (template: LabelTemplate | null): string =>
    createHash("sha256").update(stableCanonicalJson(template)).digest("hex")

/** One process observation, not template history or a per-row label ledger. */
export interface LabelTemplateObservation {
    readonly template: LabelTemplate | null
    readonly hash: string
    readonly observedBase: number
}
export function observeLabelTemplate(previous: LabelTemplateObservation | undefined,
    template: LabelTemplate | null, revision: number): LabelTemplateObservation {
    const hash = labelTemplateHash(template)
    return previous?.hash === hash ? previous : { template, hash, observedBase: revision }
}

/** R-70: a successful CAS proves the template was installed AFTER base. For an
 * unknown datum only a later bound revision beyond our first observation proves
 * inclusion. Equality is deliberately non-crediting, including late overruns. */
export function labelTemplateIncluded(sessionID: Session.ID,
    state: Pick<IcmV2State, "writerSessionID" | "labelTemplateBase" | "labelTemplateHash">,
    template: LabelTemplate | null, readingRevision: number | undefined,
    observed?: LabelTemplateObservation): boolean {
    if (readingRevision === undefined) return false
    const hash = labelTemplateHash(template), base = state.labelTemplateBase
    if (state.writerSessionID === sessionID && state.labelTemplateHash === hash &&
        base !== null && Number.isSafeInteger(base) && base >= 0)
        return readingRevision > base
    return observed?.hash === hash && readingRevision > observed.observedBase
}

/** One CAS attempt from this read; rejection is not success and is never retried
 * against a silently refreshed base. The caller checks again at a later preRender. */
export async function commitLabelTemplate(
    context: Pick<ContextDomain, "commit">,
    sessionID: Session.ID,
    view: Pick<View, "revision" | "template">,
    labels: LabelTemplate,
    entry: Pick<IcmV2SessionState, "ownerState" | "latestViewRevision" | "labelEnrollmentPending"> & Partial<Pick<IcmV2SessionState, "accounting">>,
    /** CP-ctx-103 R6: the caller's entry is still the current one; checked before the commit and before installing. */
    current?: () => boolean,
): Promise<CommitResult | null> {
    assertIcmReady(context, sessionID, entry)
    if (current && !current()) return null
    if (sameLabelTemplate(view.template, labels) && !entry.labelEnrollmentPending) return null
    if (entry.ownerState.writerSessionID !== sessionID)
        throw new Error("ICM label write requires the normalized session state")
    const state = encodeIcmV2StateForSession(sessionID, { ...entry.ownerState,
        labelTemplateBase: view.revision, labelTemplateHash: labelTemplateHash(labels),
    })
    const result = await context.commit(sessionID, {
        base: view.revision, author: { kind: "preparation" }, records: [], labels,
        state,
    })
    if (result.ok) {
        assertIcmReady(context, sessionID, entry)
        if (current && !current()) return result // Core holds the labels; an ended lifetime installs nothing
        entry.labelEnrollmentPending = false
        // A late response must not roll a newer local K-8 observation backward.
        if ((entry.latestViewRevision ?? view.revision) <= result.revision) {
            entry.ownerState = decodeIcmV2State(state)
            entry.latestViewRevision = result.revision
        }
        if (entry.accounting?.expectedRevision === view.revision) {
            // This receipt explains the head and its label change, not an application
            // delta or a guessed author position. The sent load keeps its old revision.
            entry.accounting.recordRevision ??= entry.accounting.presentationRevision ?? entry.accounting.expectedRevision
            entry.accounting.expectedRevision = result.revision
            entry.accounting.presentationRevision = result.revision
            observeAccountingTemplate(entry.accounting, labels, view.revision, state)
        }
    }
    return result
}
