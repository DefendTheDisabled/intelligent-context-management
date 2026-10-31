import type { Session } from "@opencode/schema/session"
import type { PluginConfig } from "../../config"
import { MESSAGE_REF_MIN_WIDTH } from "../../ref-grammar"
import type { ContextDomain, LabelTemplate, View, CommitResult } from "./owner-contract"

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

/** One CAS attempt from this read; rejection is not success and is never retried
 * against a silently refreshed base. The caller checks again at a later preRender. */
export async function commitLabelTemplate(
    context: Pick<ContextDomain, "commit">,
    sessionID: Session.ID,
    view: View,
    labels: LabelTemplate,
): Promise<CommitResult | null> {
    if (sameLabelTemplate(view.template, labels)) return null
    return context.commit(sessionID, {
        base: view.revision, author: { kind: "preparation" }, records: [], labels,
    })
}
