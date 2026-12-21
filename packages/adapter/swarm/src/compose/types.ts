// Compose registration and option contracts for the swarm adapter.
import { HarnessSdkError } from '@anureo/sdk'
import type { Client } from '@anureo/sdk'
import type { DslCatalog, WorkflowPlan, WorkflowRun } from '@anureo/compose/dsl'
import type { z } from 'zod'
import { isBeeId } from '../profiles'
import type { BeerOptions } from './beer'
import type { ComposeProfileRef } from './pool'

export type { ComposeProfileRef }

export type ComposeBeeOptions<S extends z.ZodObject = z.ZodObject> = Omit<BeerOptions<S>, 'client' | 'cwd' | 'permissionMode'>

/** Context handed to a registered workflow run; client maps agent()/beer() onto bees. */
export interface SwarmComposeRunContext {
  /** Swarm façade client. Pass it as AgentOptions.client so each agent()/beer() step runs as a bee. */
  readonly client: Client
  readonly cwd: string
  /** Launch a bee using this run's client and workspace, without importing the SDK in the file. */
  readonly beer: {
    (prompt: string, options?: ComposeBeeOptions<never>): Promise<string | null>
    <S extends z.ZodObject>(prompt: string, options: ComposeBeeOptions<S> & { schema: S }): Promise<z.output<S> | null>
  }
  readonly runId: string
  /** Aborted when the outer turn ends; queued steps are cancelled, completed steps stay journaled. */
  readonly signal: AbortSignal
}

/** A workflow file registered with the adapter. */
export interface SwarmComposeRegistration<S extends z.ZodObject = z.ZodObject> {
  /** Lowercase slug identifying the Compose task to compose_list/compose_run and run manifests. */
  id: string
  /** One-line description shown to agents choosing between Compose tasks. */
  description: string
  /** Bump when step semantics change; participates in the run manifest and resume validation. */
  revision: string
  /** Optional zod object validating and typing args from compose_run. */
  argsSchema?: S
  /** Execute the Compose task. Return a JSON-serializable value for compose_status and host callers. */
  run(args: z.output<S>, context: SwarmComposeRunContext): Promise<unknown>
}

/** Budgets for Compose execution; defaults in parseSwarmComposeOptions. */
export interface SwarmComposeLimits {
  /** Concurrent Compose steps across all runs in one session. Default 8. */
  maxConcurrentSteps?: number
  /** Steps of one run waiting for a slot or bee. Default 64. */
  maxQueueDepthPerRun?: number
  /** Total delegations one run may start. Default 128. */
  maxStepsPerRun?: number
  /** Maximum Compose nesting depth; 0 forbids member-triggered runs. Default 1. */
  maxDepth?: number
}

export type SwarmWorkflowGraph = {
  id: string
  nodes: Array<Pick<WorkflowPlan['nodes'][number], 'id' | 'kind' | 'action'>>
  edges: Array<{ from: string; to: string; output: string; input: string }>
}

export interface SwarmDslWorkflow {
  graph: SwarmWorkflowGraph
  /** Bind the node to an explicit harness or to a fixed Bee profile. */
  run(args: unknown, clientForNode: (nodeId: string, options?: { profile?: ComposeProfileRef; harness?: string }) => Client): WorkflowRun
}

export interface SwarmWorkflowAuthoring {
  readonly catalog: DslCatalog
  compile(source: string):
    | { ok: true; workflow: SwarmDslWorkflow; inputs: WorkflowPlan['inputs'] }
    | { ok: false; diagnostics: readonly { code: string; message: string; line: number; column: number }[] }
}

export interface SwarmComposeOptions extends SwarmComposeLimits {
  /** Registered Compose tasks available by ID. */
  registrations: readonly SwarmComposeRegistration[]
  /** Optional trusted file loader. Only the main agent can run a file through MCP. */
  loadFile?(path: string, signal: AbortSignal): Promise<SwarmComposeRegistration>
  /** Resolve a revision-pinned declarative workflow requested by the host. */
  loadWorkflow?(file: string, revision: string, signal: AbortSignal): Promise<SwarmDslWorkflow>
  /** Opt in to compiling and running DSL source supplied by the main agent. */
  workflowAuthoring?: SwarmWorkflowAuthoring
  /** Resolve an explicit DSL harness ID to a caller-owned Client. */
  workflowBackend?(harness: string): Client
  /** Journal directory for run manifests and step journals; omit to journal into a private scratch directory removed on session close (such runs cannot be resumed). */
  journalDirectory?: string
  /** Optional read-only fallback for resuming runs written to the former journal directory. */
  legacyJournalDirectory?: string
  /** Advertise turn.outputSchema to Compose steps. Optimistic default true. */
  outputSchema?: boolean
}

export interface ParsedSwarmComposeOptions {
  readonly registrations: readonly SwarmComposeRegistration[]
  readonly loadFile?: SwarmComposeOptions['loadFile']
  readonly loadWorkflow?: SwarmComposeOptions['loadWorkflow']
  readonly workflowAuthoring?: SwarmWorkflowAuthoring
  readonly workflowBackend?: SwarmComposeOptions['workflowBackend']
  readonly limits: Required<SwarmComposeLimits>
  readonly journalDirectory?: string
  readonly legacyJournalDirectory?: string
  readonly outputSchema: boolean
}

const DEFAULT_LIMITS: Required<SwarmComposeLimits> = { maxConcurrentSteps: 8, maxQueueDepthPerRun: 64, maxStepsPerRun: 128, maxDepth: 1 }

/** Validate one registration supplied by an embedding application or file loader. */
export function parseSwarmComposeRegistration(value: unknown): SwarmComposeRegistration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a registration object')
  const entry = value as Record<string, unknown>
  if (!isBeeId(entry.id)) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a lowercase registration id matching ^[a-z][a-z0-9-]{0,39}$')
  if (typeof entry.description !== 'string' || !entry.description.trim() || entry.description.length > 4000) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a nonempty description of at most 4000 characters')
  if (typeof entry.revision !== 'string' || !entry.revision.trim() || entry.revision.length > 64) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a nonempty revision of at most 64 characters')
  if (typeof entry.run !== 'function') throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a run function')
  if (entry.argsSchema !== undefined && (typeof entry.argsSchema !== 'object' || typeof (entry.argsSchema as { safeParse?: unknown }).safeParse !== 'function')) {
    throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'argsSchema must be a zod object')
  }
  for (const key of Object.keys(entry)) if (!['id', 'description', 'revision', 'argsSchema', 'run'].includes(key)) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', `Unknown registration field "${key}"`)
  return { id: entry.id, description: entry.description, revision: entry.revision, ...(entry.argsSchema === undefined ? {} : { argsSchema: entry.argsSchema as SwarmComposeRegistration['argsSchema'] }), run: entry.run as SwarmComposeRegistration['run'] }
}

/** Validate and detach Compose options; undefined feature configuration returns undefined. */
export function parseSwarmComposeOptions(value: SwarmComposeOptions | undefined): ParsedSwarmComposeOptions | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || !Array.isArray(value.registrations) ||
      (value.loadFile !== undefined && typeof value.loadFile !== 'function') ||
      (value.loadWorkflow !== undefined && typeof value.loadWorkflow !== 'function') ||
      (value.workflowBackend !== undefined && typeof value.workflowBackend !== 'function')) {
    throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a Compose registrations array and an optional file loader')
  }
  const authoring = value.workflowAuthoring
  if (authoring !== undefined && (!authoring || typeof authoring.compile !== 'function' ||
      !Array.isArray(authoring.catalog?.types) || !Array.isArray(authoring.catalog?.actions))) {
    throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a workflow catalog and compiler')
  }
  const registrations = value.registrations.map(parseSwarmComposeRegistration)
  const ids = new Set(registrations.map(registration => registration.id))
  if (ids.size !== registrations.length) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Duplicate Compose id')
  const limits: Required<SwarmComposeLimits> = {
    ...DEFAULT_LIMITS,
    ...(value.maxConcurrentSteps === undefined ? {} : { maxConcurrentSteps: value.maxConcurrentSteps }),
    ...(value.maxQueueDepthPerRun === undefined ? {} : { maxQueueDepthPerRun: value.maxQueueDepthPerRun }),
    ...(value.maxStepsPerRun === undefined ? {} : { maxStepsPerRun: value.maxStepsPerRun }),
    ...(value.maxDepth === undefined ? {} : { maxDepth: value.maxDepth }),
  }
  for (const [key, limit] of Object.entries(limits)) {
    if (!Number.isSafeInteger(limit) || limit < (key === 'maxDepth' ? 0 : 1)) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', `Invalid ${key}`)
  }
  for (const directory of [value.journalDirectory, value.legacyJournalDirectory]) {
    if (directory !== undefined && (typeof directory !== 'string' || !directory.trim())) {
      throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Expected a nonempty Compose journal directory')
    }
  }
  if (value.outputSchema !== undefined && typeof value.outputSchema !== 'boolean') throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'outputSchema must be boolean')
  return {
    registrations,
    loadFile: value.loadFile,
    loadWorkflow: value.loadWorkflow,
    workflowAuthoring: authoring,
    workflowBackend: value.workflowBackend,
    limits,
    journalDirectory: value.journalDirectory,
    legacyJournalDirectory: value.legacyJournalDirectory,
    outputSchema: value.outputSchema ?? true,
  }
}
