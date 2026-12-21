import type { JsonSchema } from '@anureo/protocol'
import type { ApprovalMode } from '@anureo/sdk'
import type { JsonValue } from '../persistence/json'
import type { Diagnostic, SourceSpan } from './ast'
import { isIdentifier } from './ast'

export type { Diagnostic, SourceSpan }
export type { JsonValue }
export type TypeId = `${string}@${number}`
export type ActionId = `${string}@${number}`
export type ActionKind = 'code' | 'agent' | 'llm'
export type PortValues = Readonly<Record<string, JsonValue>>
export const approvalModes = ['manual', 'auto', 'bypass'] as const satisfies readonly ApprovalMode[]

export interface AgentExecution {
  readonly harness?: string
  readonly model?: string
  readonly baseUrl?: string
  readonly apiKeyRef?: string
  readonly approvalMode?: ApprovalMode
}

export interface PortRef {
  readonly node: string
  readonly port: string
}

export interface OutputPort {
  readonly id: string
  readonly type: TypeId
}

export type InputPort = OutputPort & (
  | { readonly required: true }
  | { readonly required: false; readonly default?: JsonValue }
)

export interface ActionSpec {
  readonly id: ActionId
  readonly kind: ActionKind
  readonly inputs: readonly InputPort[]
  readonly outputs: readonly OutputPort[]
}

export interface DslCatalog {
  readonly types: readonly { readonly id: TypeId; readonly schema: JsonSchema }[]
  readonly actions: readonly ActionSpec[]
}

export interface WorkflowPlan {
  readonly version: 1
  readonly id: string
  readonly inputs: readonly InputPort[]
  readonly types: DslCatalog['types']
  readonly nodes: readonly {
    readonly id: string
    readonly kind: ActionKind
    readonly action: ActionId
    readonly inputs: readonly InputPort[]
    readonly outputs: readonly OutputPort[]
    /** Present when an agent or LLM node is defined in workflow source. */
    readonly definition?: { readonly prompt: string }
    /** Bound through the plan using `using.<name>` targets, outside the node's data ports. */
    readonly using?: readonly (InputPort & { readonly id: keyof AgentExecution })[]
    readonly span: SourceSpan
  }[]
  readonly edges: readonly { readonly from: PortRef; readonly to: PortRef; readonly span: SourceSpan }[]
  readonly bindings: readonly {
    readonly from: { readonly input: string } | { readonly literal: JsonValue }
    readonly to: PortRef
    readonly span: SourceSpan
  }[]
  readonly result: { readonly from: PortRef; readonly type: TypeId }
}

declare const compiledToken: unique symbol
export interface CompiledWorkflow {
  readonly [compiledToken]: true
  readonly plan: WorkflowPlan
}

export type CompileResult =
  | { readonly ok: true; readonly workflow: CompiledWorkflow }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] }

export function registeredName(id: string): string | undefined {
  const [name, version, extra] = id.split('@')
  if (isIdentifier(name!) && version && extra === undefined && /^[1-9][0-9]*$/.test(version)
    && Number.isSafeInteger(Number(version))) return name
}
