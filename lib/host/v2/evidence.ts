/** Raw-row vocabulary retained from P. No source-selection/stock fallback on 3.x. */
export interface StoredRow {
    readonly id: string
    readonly type: string
    readonly time?: { readonly created?: unknown; readonly completed?: unknown }
    readonly metadata?: Record<string, unknown>
    readonly [field: string]: unknown
}

// TODO(C-6): map Core's raw bodies plus record readback into the policy view.
// Deliberately no reader or partial mapping here: it must not recreate P's selection.
