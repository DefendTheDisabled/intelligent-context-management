/**
 * TEST-SIDE CP-ocp-048 §3.8 step 3 replica, not imported from the host checkout.
 * Ground: packages/opencode/src/plugin/transform-barrier.ts at
 * 1c26fb92239c0888fbab663bf2f288881dff8134, apply() lines121–209.
 * The host's valid-message apply walk is reproduced; defensive read/logging are outside this
 * producer test. No field whitelist or equality diff decides what to accept.
 */
type Message = {
    info: { id: string; [key: string]: any }
    parts: Array<{ id: string; [key: string]: any }>
}

export function applyDeclarations(
    certified: readonly Message[],
    plugin: readonly Message[],
    declared: ReadonlySet<string>,
): Message[] {
    const pluginMessages = new Map<string, Message>()
    const pluginParts = new Map<string, { part: Message["parts"][number]; owner: string }>()
    const duplicateMessages = new Set<string>()
    const duplicateParts = new Set<string>()
    for (const message of plugin) {
        if (pluginMessages.has(message.info.id)) duplicateMessages.add(message.info.id)
        if (!pluginMessages.has(message.info.id)) pluginMessages.set(message.info.id, message)
        for (const part of message.parts) {
            if (pluginParts.has(part.id)) duplicateParts.add(part.id)
            if (!pluginParts.has(part.id))
                pluginParts.set(part.id, { part, owner: message.info.id })
        }
    }
    const certifiedMessages = new Set(certified.map((message) => message.info.id))
    const certifiedParts = new Set(
        certified.flatMap((message) => message.parts.map((part) => part.id)),
    )
    const declaredMessage = (id: string) => declared.has(id) && !duplicateMessages.has(id)
    const declaredPart = (id: string, owner: string) =>
        !duplicateParts.has(id) && (declared.has(id) || declaredMessage(owner))
    const mergeParts = (source: Message | undefined, own: Message | undefined, owner: string) => {
        const kept: Message["parts"] = []
        for (const part of source?.parts ?? []) {
            const found = pluginParts.get(part.id)
            if (!found || duplicateParts.has(part.id)) {
                if (!found && declaredPart(part.id, owner)) continue
                kept.push(part)
                continue
            }
            if (found.owner !== owner) {
                kept.push(part)
                continue
            }
            kept.push(declaredPart(part.id, owner) ? structuredClone(found.part) : part)
        }
        if (!own) return kept
        const surviving = new Set(kept.map((part) => part.id))
        const after = new Map<string, Message["parts"]>()
        const lead: Message["parts"] = []
        let anchor: string | undefined
        for (const part of own.parts) {
            if (certifiedParts.has(part.id)) {
                if (surviving.has(part.id) && pluginParts.get(part.id)?.owner === owner)
                    anchor = part.id
                continue
            }
            if (!declaredPart(part.id, owner)) continue
            const list =
                anchor === undefined
                    ? lead
                    : (after.get(anchor) ?? after.set(anchor, []).get(anchor)!)
            list.push(structuredClone(part))
        }
        return [...lead, ...kept.flatMap((part) => [part, ...(after.get(part.id) ?? [])])]
    }
    const kept: Message[] = []
    for (const message of certified) {
        const id = message.info.id
        const own = duplicateMessages.has(id) ? undefined : pluginMessages.get(id)
        if (!own) {
            if (!duplicateMessages.has(id) && declaredMessage(id)) continue
            kept.push(message)
            continue
        }
        kept.push({
            info: declaredMessage(id) ? structuredClone(own.info) : message.info,
            parts: mergeParts(message, own, id),
        })
    }
    const surviving = new Set(kept.map((message) => message.info.id))
    const after = new Map<string, Message[]>()
    const lead: Message[] = []
    let anchor: string | undefined
    for (const message of plugin) {
        const id = message.info.id
        if (certifiedMessages.has(id)) {
            if (surviving.has(id)) anchor = id
            continue
        }
        if (!declaredMessage(id)) continue
        const added = {
            info: structuredClone(message.info),
            parts: mergeParts(undefined, message, id),
        }
        const list =
            anchor === undefined ? lead : (after.get(anchor) ?? after.set(anchor, []).get(anchor)!)
        list.push(added)
    }
    return [...lead, ...kept.flatMap((message) => [message, ...(after.get(message.info.id) ?? [])])]
}
