// Author: Partner-Opus 2026-11-06T00:30-06:00
// The production `/icm sweep` (lib/host/v2/sweep.ts runNativeSweep) over a raw transcript, for
// tests whose subject is sweep's selection, protection, valuation or after-part revisions. The
// bridge stands in for Core: its view is the transcript as stored rows, and its commit records the
// operator input and accepts nothing, so the native install keeps the candidate's own graph and
// estimate. Core commit and accepted-credit install are covered with real C0 Core in
// host-v2-nec-sweep and A1. Rows are stored settled (an assistant row carries a completed time
// when its fixture gave none, as Core stores a finished step); a fixture that wants a running
// step gives the row `time.completed: null`, or a non-terminal tool part.
import { runNativeSweep } from "../lib/host/v2/sweep"
import type { SessionState, WithParts } from "../lib/state/types"

export interface NativeSweepRun {
    report: string
    commits: any[]
}

export function settledRows(messages: WithParts[]): WithParts[] {
    for (const message of messages) {
        const info: any = message.info
        if (info.role !== "assistant") continue
        if (info.time.completed === null) delete info.time.completed
        else info.time.completed ??= info.time.created
    }
    return messages
}

export async function nativeSweep(input: {
    state: SessionState
    config: any
    logger: any
    messages: WithParts[]
    args?: string[]
    workingDirectory?: string
}): Promise<NativeSweepRun> {
    const messages = settledRows(input.messages)
    const rows = messages.map((message, seq) => ({ id: message.info.id, seq, type: message.info.role }))
    const basis: any = {
        view: { rows },
        mapped: { messages, rowByID: new Map(rows.map((row) => [row.id, row])) },
    }
    const commits: any[] = []
    const report = await runNativeSweep({
        sessionID: input.state.sessionId!,
        live: input.state,
        args: input.args ?? [],
        config: input.config,
        logger: input.logger,
        workingDirectory: input.workingDirectory ?? "",
        bridge: {
            // Sweep never stages a queue, so its read retains no queue basis.
            readPolicyView: async () => ({ rawMessages: messages, chronology: [] as any, basis, retainQueueBasis() {} }),
            commitPolicyGraph: async (commit) => {
                commits.push(commit)
            },
        },
    })
    return { report, commits }
}
