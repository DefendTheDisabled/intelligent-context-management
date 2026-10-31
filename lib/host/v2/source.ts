export interface ModelRef {
    readonly providerID: string
    readonly id: string
    readonly variant?: string
}

// TODO(C-6): operationalUser and v2Turn belong to the raw policy-view mapper.
// Donor selection, request conversion and source certification from P are not reused.
