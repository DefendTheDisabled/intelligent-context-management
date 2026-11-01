import type { SessionContext } from "@opencode/plugin/promise/session"
import type { SessionState } from "../../state/types"
import type { PluginConfig } from "../../config"
import { resolveManagementCapabilities } from "../../state/reset-eligibility"

/** Item 25/CP-078. Discovery has already run (including whollyDisabled and
 * co-tenant hooks before ICM). Observe the actual offer; never evaluate rules.
 * Build this request's context before observing, then run every guidance producer.
 * PreRender cannot use a previous offer; unobserved v2 reports no capability. */
export function observeManagementTools(
    event: Pick<SessionContext, "tools">,
    state: SessionState,
    config: PluginConfig,
) {
    state.requestContext.managementTools = Object.keys(event.tools)
    return resolveManagementCapabilities(state, config)
}
