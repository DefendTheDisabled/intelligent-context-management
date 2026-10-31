// Types only: the frozen C0 is the single contract, not a runtime dependency.
// C-23 must bind packaged declarations to the shipped host SDK before publication.
export type {
    ContextDomain, RegisterInput, OwnerHooks, View, LifecycleEvent, LabelTemplate,
    CommitResult, Reading, PreRenderFacts,
} from "../../../.c0/packages/plugin/src/promise/acf-context"
