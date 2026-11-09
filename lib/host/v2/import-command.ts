// Author: Partner-Opus 2026-11-08T19:08-06:00
// Edited by: Associate-Opus (ses_e4058fb7fffeeU7gba4KIKLJ0K) 2026-11-09T04:05-06:00 - by-design heading covers re-encodings of what v1 presents
/**
 * CP-ctx-074 §2.15 (M3d): `/icm import [--apply] [<packet path>]`. A dry run by default: it
 * reports what would convert and every numbered residual loss, and writes nothing. `--apply`
 * commits only a batch Core has just accepted as a dry run. Losses are reported for the
 * operator's decision; the command never accepts one on his behalf.
 */
import { readFile } from "node:fs/promises"
import type { Session } from "@opencode/schema/session"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { OrdinaryCounterRegistry } from "../../accounting/ordinary-body-counter"
import { v1ImportPacketPath } from "../../v1-import/paths"
import type { V1ImportResidual } from "../../v1-import/packet"
import { importV1Session, type IcmImportFacts, type IcmImportReport } from "./import"
import type { ContextDomain } from "./owner-contract"

export interface IcmImportCommandOptions {
    readonly core: Pick<ContextDomain, "view" | "bodies" | "commit">
    readonly session: (sessionID: Session.ID) => Promise<IcmImportFacts>
    readonly config: PluginConfig
    readonly registry: () => Promise<OrdinaryCounterRegistry>
    readonly logger: Logger
    /** After a successful apply: drop any warm entry so the next load is a fresh cold restore. */
    readonly applied: (sessionID: Session.ID) => void
    readonly readPacket?: (path: string) => Promise<unknown>
}

export function createIcmImportCommand(options: IcmImportCommandOptions) {
    const read = options.readPacket ?? (async (path: string) => JSON.parse(await readFile(path, "utf8")))
    return async (sessionID: string, args: readonly string[]): Promise<string> => {
        const apply = args.includes("--apply")
        const rest = args.filter((arg) => arg !== "--apply")
        if (rest.length > 1 || rest.some((arg) => arg.startsWith("--")))
            return "Usage: /icm import [--apply] [<packet path>]. Without --apply it is a dry run and changes nothing."
        const path = rest[0] ?? v1ImportPacketPath(sessionID)
        let packet: unknown
        try {
            packet = await read(path)
        } catch (error) {
            return `No v1 import packet at ${path}. Create one with:\n` +
                `  bun run scripts/v2/v1-import-extract.ts --session ${sessionID} --out "${path}"\n` +
                `(${String(error)})`
        }
        const id = sessionID as Session.ID
        const report = await importV1Session({
            core: options.core,
            sessionID: id,
            packet,
            config: options.config,
            facts: await options.session(id),
            registry: await options.registry(),
            apply,
        })
        options.logger.forSession(sessionID).info("v1 import", {
            status: report.status,
            ...(report.status === "refused" ? { code: report.code } : { summary: report.summary, revision: report.revision }),
            residuals: report.residuals.map((item) => `${item.code}:${item.count}`),
        })
        if (report.status === "applied") options.applied(id)
        return formatImportReport(report, path)
    }
}

export function formatImportReport(report: IcmImportReport, path: string): string {
    const losses = report.residuals.filter((item) => item.kind === "loss")
    // An older-than-window sidecar is a qualification of the whole conversion, shown first.
    const bestEffort = report.residuals.find((item) => item.code === "best-effort-older-sidecar")
    const designed = report.residuals.filter((item) => item.kind === "by-design" && item !== bestEffort)
    const lines: string[] = []
    if (report.status === "refused") {
        lines.push(`v1 import REFUSED (${report.code}): ${report.detail}`, "Nothing was written.")
    } else {
        const s = report.summary
        lines.push(
            report.status === "applied"
                ? `v1 import APPLIED at revision ${report.revision}.`
                : "v1 import DRY RUN — nothing was written. Core accepts this batch.",
            `Packet: ${path}`,
            `Would carry: ${s.blocks} compressed block(s), ${s.toolRevisions} output revision(s), ` +
                `${s.regions} callback-region revision(s), ${s.floorRows} legacy floor row(s), ` +
                `${s.labels} v1 message label(s), ${s.companions} folded companion row(s); ` +
                `${s.records} Core record(s) in ${s.groups} historical group(s).`,
            `Reading binding: ${s.readingBinding ? "carried and validated" : "not carried"}.`,
        )
        if (report.normalized) lines.push(`Core keeps ${report.normalized} record(s)' protected rows shown (normalized).`)
    }
    if (bestEffort) lines.push(bestEffort.detail)
    lines.push(losses.length ? "RESIDUAL LOSSES (for your decision):" : "Residual losses: none.")
    losses.forEach((item, index) => lines.push(`  ${index + 1}. ${describe(item)}`))
    if (designed.length) {
        // Not losses: v1 itself presents the same after a restart, or the item only re-encodes what
        // v1 presents (a historical v6 record in the current exact form).
        lines.push("By design (what v1 presents is unchanged):")
        for (const item of designed) lines.push(`  - ${describe(item)}`)
    }
    if (report.status === "dry-run" && !losses.length)
        lines.push(`To convert: /icm import --apply${path ? ` ${path}` : ""}`)
    else if (report.status === "dry-run")
        lines.push("Review the losses before converting; --apply accepts them for this session.")
    return lines.join("\n")
}
const describe = (item: V1ImportResidual) => `${item.code} ×${item.count}: ${item.detail}`
