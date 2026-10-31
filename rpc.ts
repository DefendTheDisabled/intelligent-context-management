/** Portable JSON Schema: the server, TUI and rpc entry carry identical definitions. */
const location = {
    directory: { type: "string" },
    workspaceID: { type: "string" },
    sessionID: { type: ["string", "null"] },
} as const

export const ICM_RPC = {
    id: "icm",
    methods: {},
    events: {
        toast: {
            schema: {
                type: "object",
                properties: {
                    ...location,
                    title: { type: "string" },
                    message: { type: "string" },
                    variant: { enum: ["info", "success", "warning", "error"] },
                    duration: { type: "number" },
                },
                required: ["directory", "sessionID", "message"],
            },
        },
        report: {
            schema: {
                type: "object",
                properties: {
                    ...location,
                    text: { type: "string" },
                    kind: { enum: ["command", "notice"] },
                },
                required: ["directory", "sessionID", "text", "kind"],
            },
        },
    },
} as const

export default ICM_RPC
