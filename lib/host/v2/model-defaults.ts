import type { Context } from "@opencode-v2/plugin"
import type { Model } from "@opencode/schema/model"
import type { PluginConfig } from "../../config"

// The published SDK predates CP-075. This is its additive catalog field, not
// a user-config write. acf-opencode resolves the user's requestOnly first, and otherwise
// refuses (CP-ocp-108, core session/notice.ts `policy`); `default: "refuse"` then only names
// the plugin as the policy's source. Built-in compact routes (CP-ctx-089) need no entry here.
type NoticeModel = Model.Info & {
    notices?: { default?: "allow" | "refuse" }
    settings?: { notices?: { requestOnly?: "allow" | "refuse" } }
}
type Editor = Parameters<Parameters<Context["model"]["transform"]>[0]>[0]

/** v1 recommendCompactDelivery's exact-key selection, on v2's plugin channel. */
export function recommendCompactModelDelivery(
    editor: Pick<Editor, "list" | "update">,
    config: PluginConfig,
): void {
    const rules = config.contextAwareness.modelModes
    for (const model of editor.list()) {
        const key = `${model.providerID}/${model.id}`
        const mode = Object.hasOwn(rules, key)
            ? rules[key]
            : Object.hasOwn(rules, model.id)
              ? rules[model.id]
              : undefined
        const notices = (model as NoticeModel).notices
        if (
            mode !== "compact" ||
            (model as NoticeModel).settings?.notices?.requestOnly !== undefined ||
            notices?.default !== undefined
        )
            continue
        editor.update(model.providerID, model.id, (updated) => {
            const target = updated as NoticeModel
            // Preserve an earlier transform's value too; update owns the mutable catalog.
            if (
                target.settings?.notices?.requestOnly === undefined &&
                target.notices?.default === undefined
            ) {
                target.notices ??= {}
                target.notices.default = "refuse"
            }
        })
    }
}

export function registerCompactDeliveryDefault(model: Context["model"], config: PluginConfig) {
    return model.transform((editor) => recommendCompactModelDelivery(editor, config))
}
