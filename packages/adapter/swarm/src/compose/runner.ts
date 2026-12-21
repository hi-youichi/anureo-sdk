// Compose execution for one swarm session: runs, step admission, façade clients and tool dispatch.
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessSdkError, sdkError, type Client, type SessionEventSink, type SubmitOptions, type TurnResult } from '@anureo/sdk'
import type { JsonSchema, JsonValue, SessionOpenParams, ToolCallItem } from '@anureo/protocol'
import { runDurable } from '@anureo/compose'
import type { RunSnapshot } from '@anureo/compose/dsl'
import { toJSONSchema } from 'zod'
import type { BeeManager } from '../bee-manager'
import { OperationStore } from '../coordination/operations'
import type { MemberBackend } from '../models'
import { bindComposeBee } from './beer'
import { ComposePool, poolKeyFor, type ComposeBeeLease, type ComposeProfileRef } from './pool'
import { parseComposeTool, mainComposeTools, MEMBER_COMPOSE_TOOLS } from './tools'
import { parseSwarmComposeRegistration, type ParsedSwarmComposeOptions, type SwarmComposeRegistration, type SwarmDslWorkflow, type SwarmWorkflowGraph } from './types'

export type ComposeRunStatus = 'running' | 'completed' | 'incomplete' | 'failed' | 'interrupted'
type RunTrigger = { kind: 'host' } | { kind: 'main' } | { kind: 'member'; beeId: string }

interface RunRecord {
  runId: string
  composeId: string
  itemId: string
  turnId: string
  legacy: boolean
  status: ComposeRunStatus
  startedAt: string
  depth: number
  parentTaskId?: string
  trigger: RunTrigger['kind']
  triggeredBy?: string
  taskIds: Set<string>
  started: number
  waiting: number
  settled: number
  resultJson?: string
  resultTruncated?: boolean
  journalRunId?: string
  error?: { code: string; message: string }
  workflow?: { graph: SwarmWorkflowGraph; snapshot?: RunSnapshot; result?: JsonValue; source?: string }
  done: Promise<void>
  events: Promise<void>
}

/** One Compose step as submitted by beer() or the façade client. */
export interface ComposeStep {
  prompt: string
  role?: string
  name?: string
  model?: string
  instructions?: string
  /** Run on a fixed Bee profile. Mutually exclusive with role, name, model and instructions. */
  profile?: ComposeProfileRef
  context?: string
  constraints?: string
  expectedOutput?: string
  outputSchema?: JsonSchema
  approvalMode?: SubmitOptions['approvalMode']
}

/** Keep the shared symbol key for existing authoring packages. */
export const swarmComposeClient: unique symbol = Symbol.for('anureo.adapter-swarm/swarm-workflow-client')
export interface SwarmComposeDelegate {
  readonly run: { runId: string; depth: number }
  readonly outputSchemaAdvertised: boolean
  turnEnded(): boolean
  step(step: ComposeStep): Promise<TurnResult>
}

const turnEndedError = () => new HarnessSdkError('SWARM_COMPOSE_TURN_ENDED', 'The outer turn ended; queued Compose steps were cancelled')
const RESULT_PREVIEW_BYTES = 16 * 1024
const RESULT_JSON_BYTES = 64 * 1024

/** Host directives use /compose or its legacy /workflow alias. */
type DslTarget = { file: string; revision: string }
type AuthoredDslTarget = { workflow: SwarmDslWorkflow; source: string }

export type ComposeDirective =
  | { kind: 'list' }
  | { kind: 'run'; composeId: string; args?: unknown; resumeFrom?: string }
  | ({ kind: 'dsl'; args: Record<string, unknown> } & DslTarget)

export function parseComposeDirective(text: string): ComposeDirective | 'invalid' | undefined {
  if (!/^\/(?:compose|workflow)(?=\s|$)/.test(text)) return undefined
  const match = /^\/(?:compose|workflow)[ \t]+(list|run|resume|dsl)(?:[ \t]+([\s\S]*))?$/.exec(text.trim())
  if (!match) return 'invalid'
  const [, verb, raw = ''] = match
  if (verb === 'list') return raw.trim() ? 'invalid' : { kind: 'list' }
  if (verb === 'dsl') {
    let value: unknown
    try { value = JSON.parse(raw) } catch { return 'invalid' }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid'
    const { file, revision, args } = value as Record<string, unknown>
    if (typeof file !== 'string' || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || !args || typeof args !== 'object' || Array.isArray(args)) return 'invalid'
    return { kind: 'dsl', file, revision, args: args as Record<string, unknown> }
  }
  if (verb === 'run') {
    const target = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw.trim())
    if (!target) return 'invalid'
    const [, composeId] = target
    let remaining = target[2] ?? ''
    let resumeFrom: string | undefined
    const resume = /^--resume\s*=?\s*(\S+)(?:\s+([\s\S]*))?$/.exec(remaining)
    if (resume) { resumeFrom = resume[1]; remaining = resume[2] ?? '' }
    let args: unknown
    if (remaining.trim()) {
      try { args = JSON.parse(remaining) } catch { return 'invalid' }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'invalid'
    }
    return { kind: 'run', composeId, ...(args !== undefined ? { args } : {}), ...(resumeFrom !== undefined ? { resumeFrom } : {}) }
  }
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (parts.length !== 2) return 'invalid'
  return { kind: 'run', composeId: parts[0], args: null, resumeFrom: parts[1] }
}

const boundPreview = (text: string): string =>
  Buffer.byteLength(text) <= RESULT_PREVIEW_BYTES ? text : `${text.slice(0, RESULT_PREVIEW_BYTES)}…[truncated]`

/**
 * Owns every workflow run of one swarm session. Runs triggered by the host
 * execute inside the outer turn; main-agent and member runs execute in the
 * background while their starter polls compose_status. All runs settle before
 * the turn completes: queued steps are cancelled, completed steps stay journaled.
 */
export class ComposeRunner {
  private readonly runs = new Map<string, RunRecord>()
  private readonly workflowOperations = new OperationStore()
  private pool?: ComposePool
  private ended = new AbortController()
  private running = 0
  private readonly slotWaiters: Array<{ resolve: () => void; reject: (error: HarnessSdkError) => void }> = []
  private waiters = 0
  private closed = false
  private turnId?: string
  private scratch?: Promise<string>

  constructor(private readonly deps: {
    members: BeeManager
    params: SessionOpenParams
    sink: SessionEventSink
    options: ParsedSwarmComposeOptions
    resolveBackend: (role: string) => MemberBackend
    defaultStepRole?: string
    /** Bounds the wait for runs to settle after the turn stops; omitted waits indefinitely. */
    settleTimeoutMs?: number
  }) {}

  get options() { return this.deps.options }

  turnEnded(): boolean { return this.closed || this.ended.signal.aborted }

  beginTurn(turnId: string) {
    if (this.options.workflowAuthoring) this.workflowOperations.begin()
    this.turnId = turnId
    this.ended = new AbortController()
    this.pool ??= new ComposePool({
      createBee: (spec, backend) => this.deps.members.createComposeBee(spec, backend),
      closeBee: (beeId, completed) => this.deps.members.closeComposeBee(beeId, completed),
      beeSlots: this.deps.members.beeSlots,
    })
  }

  stopTurn(): void {
    this.ended.abort()
    for (const waiter of this.slotWaiters.splice(0)) waiter.reject(turnEndedError())
  }

  /**
   * Cancel queued steps, await run settlement, then close idle pooled bees. The wait for runs is
   * bounded by settleTimeoutMs: a step stuck on a member that never confirms its stop must not hold
   * the turn open. Returns true when runs were still unsettled at the deadline.
   */
  async settleTurn(completed = false): Promise<boolean> {
    if (!this.pool && this.runs.size === 0) return false
    this.stopTurn()
    const runs = Promise.allSettled([...this.runs.values()].map(record => record.done)).then(() => false)
    const limit = this.deps.settleTimeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = limit === undefined ? await runs : await Promise.race([
      runs,
      new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), limit) }),
    ]).finally(() => clearTimeout(timer))
    const pool = this.pool
    this.pool = undefined
    this.turnId = undefined
    await pool?.settle(completed && !timedOut)
    const terminal = [...this.runs.values()].filter(record => record.status !== 'running')
    for (const record of terminal.slice(0, Math.max(0, terminal.length - 64))) this.runs.delete(record.runId)
    return timedOut
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const timedOut = await this.settleTurn()
    // Leave the scratch journal in place while a stuck run may still write to it.
    const scratch = this.scratch
    if (scratch && !timedOut) await rm(await scratch, { recursive: true, force: true }).catch(() => {})
  }

  /** Journal root: the configured directory, else a private scratch directory removed on close. */
  private journalRoot(): Promise<string> {
    return this.options.journalDirectory !== undefined
      ? Promise.resolve(this.options.journalDirectory)
      : this.scratch ??= mkdtemp(join(tmpdir(), 'anureo-swarm-compose-'))
  }

  /** Start a run and return its runId; the run itself settles through record.done. */
  async start(target: string | { path: string } | DslTarget | AuthoredDslTarget, args: unknown, trigger: RunTrigger, resumeFrom?: string, legacy = false): Promise<string> {
    const turnId = this.turnId
    const signal = this.ended.signal
    if (!turnId || this.turnEnded()) throw new HarnessSdkError('SWARM_TOOLS_INACTIVE')
    let registration: SwarmComposeRegistration | undefined
    let workflow: SwarmDslWorkflow | undefined
    let source: string | undefined
    if (typeof target === 'string') {
      registration = this.options.registrations.find(candidate => candidate.id === target)
    } else if ('file' in target) {
      if (trigger.kind !== 'host' || !this.options.loadWorkflow) throw new HarnessSdkError('SWARM_DSL_UNAVAILABLE')
      workflow = await this.options.loadWorkflow(target.file, target.revision, signal)
    } else if ('workflow' in target) {
      if (trigger.kind !== 'main') throw new HarnessSdkError('SWARM_DSL_UNAVAILABLE')
      workflow = target.workflow
      source = target.source
    } else {
      const loadFile = this.options.loadFile
      if (trigger.kind !== 'main' || !loadFile) throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS')
      const loaded = await loadFile(target.path, signal)
      registration = parseSwarmComposeRegistration(loaded)
    }
    if (signal.aborted || this.turnId !== turnId) throw turnEndedError()
    const composeId = workflow?.graph.id ?? registration?.id
    if (!composeId) throw new HarnessSdkError('SWARM_UNKNOWN_COMPOSE')
    let depth = 0
    let parentTaskId: string | undefined
    if (trigger.kind === 'member') {
      const current = this.deps.members.currentTaskOf(trigger.beeId)
      if (!current) throw new HarnessSdkError('SWARM_COMPOSE_MEMBER_IDLE', 'A bee may only start Compose tasks while running one of its tasks')
      depth = current.depth + 1
      parentTaskId = current.taskId
    }
    if (depth > this.options.limits.maxDepth) throw new HarnessSdkError('SWARM_COMPOSE_DEPTH', `Compose nesting exceeds maxDepth ${this.options.limits.maxDepth}`)
    if (resumeFrom !== undefined && this.options.journalDirectory === undefined) {
      throw new HarnessSdkError('SWARM_COMPOSE_RESUME_UNSUPPORTED', 'Runs without a journal directory cannot be resumed')
    }
    const runId = resumeFrom ?? randomUUID()
    const existing = this.runs.get(runId)
    if (existing) {
      if (existing.status === 'running') throw new HarnessSdkError('SWARM_COMPOSE_RUN_ACTIVE')
      if (existing.composeId !== composeId) throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS', 'resumeFrom belongs to a different Compose task')
    }
    const record: RunRecord = {
      runId, composeId, itemId: randomUUID(), turnId, legacy, status: 'running', startedAt: new Date().toISOString(), depth,
      ...(parentTaskId !== undefined ? { parentTaskId } : {}),
      trigger: trigger.kind, ...(trigger.kind === 'member' ? { triggeredBy: trigger.beeId } : {}),
      taskIds: new Set(), started: 0, waiting: 0, settled: 0, done: Promise.resolve(), events: Promise.resolve(),
      ...(workflow ? { workflow: { graph: workflow.graph, ...(source === undefined ? {} : { source }) } } : {}),
    }
    this.runs.set(runId, record)
    record.done = workflow ? this.executeWorkflow(record, workflow, args, signal) : this.execute(record, registration!, args, resumeFrom)
    return runId
  }

  private async executeWorkflow(record: RunRecord, workflow: SwarmDslWorkflow, args: unknown, signal: AbortSignal): Promise<void> {
    try {
      await this.publishRun(record, 'started')
      signal.throwIfAborted()
      const run = workflow.run(args, (nodeId, options) => this.client(record, nodeId, options))
      const stop = () => run.cancel()
      const unsubscribe = run.subscribe(() => {
        record.workflow!.snapshot = run.snapshot()
        void this.publishRun(record, 'progress').catch(cause => this.deps.sink.fail(cause).catch(() => {}))
      })
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      try {
        const result = await run.result
        record.workflow!.snapshot = run.snapshot()
        if (result.status === 'unknown') {
          record.status = 'failed'
          record.error = { code: 'DSL_OUTCOME_UNKNOWN', message: 'A workflow step outcome could not be confirmed' }
        } else if (signal.aborted || result.status === 'cancelled') {
          record.status = 'interrupted'
        } else if (result.status === 'failed') {
          record.status = 'failed'
          record.error = { code: 'DSL_STEP_FAILED', message: 'A workflow step failed' }
        } else if (result.status === 'succeeded') {
          record.status = 'completed'
          record.workflow!.result = result.value
        }
      } finally {
        unsubscribe()
        signal.removeEventListener('abort', stop)
      }
    } catch (cause) {
      const error = sdkError(cause, 'DSL_RUN_FAILED')
      record.status = signal.aborted ? 'interrupted' : 'failed'
      if (record.status === 'failed') record.error = { code: error.code, message: (error.message ?? '').slice(0, 2000) }
    } finally {
      try { await this.publishRun(record, 'completed') }
      catch (cause) { void this.deps.sink.fail(cause).catch(() => {}) }
    }
  }

  private async execute(record: RunRecord, registration: SwarmComposeRegistration, argsInput: unknown, resumeFrom?: string): Promise<void> {
    try {
      await this.publishRun(record, 'started')
      if (this.turnEnded()) throw turnEndedError()
      let resumeDirectory = this.options.journalDirectory
      // A resumed run inherits the source run's input from its manifest; the directive
      // carries no args. start() has already required a journal directory for resumes.
      if (resumeFrom !== undefined) {
        try {
          if (!/^[a-zA-Z0-9_-]{1,128}$/.test(resumeFrom)) throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS')
          const manifestText = await readFile(join(resumeDirectory!, resumeFrom, 'run.json'), 'utf8').catch(cause => {
            const fallback = this.options.legacyJournalDirectory
            if (!fallback || cause?.code !== 'ENOENT') throw cause
            resumeDirectory = fallback
            return readFile(join(fallback, resumeFrom, 'run.json'), 'utf8')
          })
          const manifest = JSON.parse(manifestText) as { identity?: { input?: unknown } }
          argsInput = manifest.identity?.input ?? null
        } catch {
          record.status = 'failed'
          record.error = { code: 'SWARM_COMPOSE_RESUME_NOT_FOUND', message: `cannot read the source run manifest for ${resumeFrom}` }
          return
        }
      }
      if (registration.argsSchema !== undefined) {
        const parsed = registration.argsSchema.safeParse(argsInput ?? null)
        if (!parsed.success) {
          record.status = 'failed'
          record.error = { code: 'SWARM_INVALID_COMPOSE_ARGS', message: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 2000) || 'args rejected by the Compose schema' }
          return
        }
        argsInput = parsed.data
      }
      const client = this.client(record)
      const cwd = this.deps.params.cwd
      const outcome = await runDurable({
        name: registration.id,
        revision: registration.revision,
        input: (argsInput ?? null) as JsonValue,
        ...(resumeFrom === undefined ? { runId: record.runId } : {}),
        // The durable contract requires a storage root. Without a configured journal directory the
        // run journals into a session-private scratch directory that close() removes.
        directory: await this.journalRoot(),
        ...(resumeFrom !== undefined && resumeDirectory !== undefined ? { resumeFrom: { directory: resumeDirectory, runId: resumeFrom } } : {}),
      }, async () => await registration.run(argsInput as never, {
        client,
        cwd,
        beer: bindComposeBee(client, cwd),
        runId: record.runId,
        signal: this.ended.signal,
      }) as never)
      record.status = outcome.status
      // A run that cannot finish inside the turn was interrupted, whatever its body returned.
      if (this.turnEnded()) record.status = 'interrupted'
      // A resumed run continues in a fresh journal directory; track it for later resumeFrom chaining.
      record.journalRunId = outcome.runId
      const json = outcome.result === undefined ? 'null' : JSON.stringify(outcome.result) ?? 'null'
      record.resultTruncated = json.length > RESULT_JSON_BYTES
      record.resultJson = record.resultTruncated ? JSON.stringify({ truncated: true, bytes: json.length }) : json
    } catch (cause) {
      const error = sdkError(cause, 'SWARM_COMPOSE_FAILED')
      record.status = this.turnEnded() || error.code === 'SWARM_COMPOSE_TURN_ENDED' ? 'interrupted' : 'failed'
      record.error = { code: error.code, message: (error.message ?? '').slice(0, 2000) }
    } finally {
      this.deps.members.expireRunMessages(record.runId)
      try { await this.publishRun(record, 'completed') }
      catch (cause) { void this.deps.sink.fail(cause).catch(() => {}) }
    }
  }

  /** Execute a host directive inside the current outer turn and derive its TurnResult. */
  async runHostDirective(directive: ComposeDirective, legacy = false): Promise<TurnResult> {
    if (directive.kind === 'list') return { status: 'completed', text: JSON.stringify(this.list(legacy)), items: [] }
    const runId = directive.kind === 'dsl'
      ? await this.start(directive, directive.args, { kind: 'host' })
      : await this.start(directive.composeId, directive.args ?? null, { kind: 'host' }, directive.resumeFrom, legacy)
    const record = this.runs.get(runId)!
    await record.done
    const payload = this.statusPayload(record, legacy)
    if (record.status === 'failed') {
      return { status: 'failed', text: JSON.stringify(payload), items: [], error: { code: record.error?.code ?? 'SWARM_COMPOSE_FAILED', message: record.error?.message ?? 'The Compose run failed', retryable: false, outcomeUnknown: record.workflow?.snapshot?.status === 'unknown' } }
    }
    if (record.status === 'interrupted') return { status: 'interrupted', text: JSON.stringify(payload), items: [] }
    return { status: 'completed', text: JSON.stringify(payload), items: [] }
  }

  /** Main-agent Compose tools share validation and execution with member tools. */
  async callMain(name: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.callTool({ kind: 'main' }, name, input, signal)
  }

  /** Member tool dispatch scoped to one bee by its dedicated lease. */
  async memberCall(beeId: string, name: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.callTool({ kind: 'member', beeId }, name, input, signal)
  }

  private async callTool(trigger: Exclude<RunTrigger, { kind: 'host' }>, tool: string, input: unknown, signal?: AbortSignal) {
    const { name, legacy, args } = parseComposeTool(tool, input, trigger.kind === 'main' ? mainComposeTools(!!this.options.loadFile, !!this.options.workflowAuthoring) : MEMBER_COMPOSE_TOOLS)
    if (name === 'compose_dsl_catalog' || name === 'compose_dsl_validate' || name === 'compose_dsl_run') {
      return this.callWorkflowAuthoring(name, args)
    }
    if (name === 'compose_list') return this.list(legacy)
    if (name === 'compose_run') {
      const target = typeof args.path === 'string' ? { path: args.path } : String(args.composeId)
      const runId = await this.start(target, args.args ?? null, trigger, typeof args.resumeFrom === 'string' ? args.resumeFrom : undefined, legacy)
      const { composeId } = this.runs.get(runId)!
      return { runId, ...(legacy ? { workflowId: composeId } : { composeId }), status: 'running' }
    }
    if (name === 'compose_send' && trigger.kind === 'member') {
      const taskId = String(args.taskId)
      const runId = this.deps.members.composeTaskRun(taskId)
      const record = runId !== undefined ? this.runs.get(runId) : undefined
      if (!record || record.triggeredBy !== trigger.beeId) throw new HarnessSdkError('SWARM_UNKNOWN_TASK', 'Only tasks of runs started by this bee are addressable')
      return this.deps.members.composeSend(runId!, taskId, String(args.message), args.delivery as 'currentTurn' | 'nextAssignment')
    }
    return this.status(String(args.runId), Number(args.timeoutMs ?? 0), legacy, signal)
  }

  private callWorkflowAuthoring(name: 'compose_dsl_catalog' | 'compose_dsl_validate' | 'compose_dsl_run', args: Record<string, unknown>) {
    const authoring = this.options.workflowAuthoring
    if (!authoring) throw new HarnessSdkError('SWARM_DSL_UNAVAILABLE')
    if (!this.turnId || this.turnEnded()) throw new HarnessSdkError('SWARM_TOOLS_INACTIVE')
    if (name === 'compose_dsl_catalog') return { catalog: authoring.catalog, operationScope: this.workflowOperations.scope() }
    const source = String(args.source)
    if (Buffer.byteLength(source) > 32 * 1024) throw new HarnessSdkError('SWARM_DSL_SOURCE_TOO_LARGE')
    if (name === 'compose_dsl_validate') {
      const compiled = authoring.compile(source)
      return compiled.ok ? { ok: true, graph: compiled.workflow.graph, inputs: compiled.inputs } : compiled
    }
    const turnId = this.turnId
    return this.workflowOperations.run(name, args.operationKey, { source, args: args.args }, async () => {
      if (turnId !== this.turnId || this.turnEnded()) throw turnEndedError()
      const compiled = authoring.compile(source)
      if (!compiled.ok) return compiled
      const runId = await this.start({ workflow: compiled.workflow, source }, args.args, { kind: 'main' })
      return { ok: true, runId, composeId: compiled.workflow.graph.id, status: 'running' }
    })
  }

  private list(legacy: boolean) {
    if (legacy) {
      return { workflows: this.options.registrations.map(({ id, description, revision }) => ({ id, description, revision })) }
    }
    return { composes: this.options.registrations.map(({ id, description, revision, argsSchema }) => {
      let schema: unknown
      if (argsSchema) {
        try { schema = toJSONSchema(argsSchema, { io: 'input', unrepresentable: 'any' }) }
        catch { /* The runtime schema still validates inputs when it cannot be represented as JSON. */ }
      }
      return { id, description, revision, ...(schema ? { argsSchema: schema } : {}) }
    }) }
  }

  private async status(runId: string, timeoutMs: number, legacy: boolean, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const record = this.runs.get(runId)
    if (!record) throw new HarnessSdkError('SWARM_UNKNOWN_COMPOSE_RUN')
    if (record.status === 'running' && timeoutMs > 0) {
      if (this.waiters >= 16) throw new HarnessSdkError('SWARM_WAITER_LIMIT')
      this.waiters++
      try {
        const deadline = Date.now() + timeoutMs
        while (record.status === 'running') {
          const remaining = Math.max(0, deadline - Date.now())
          if (!remaining) break
          await Promise.race([record.done.then(() => undefined), new Promise(resolve => setTimeout(resolve, Math.min(remaining, 1000)))])
          if (signal?.aborted) throw new HarnessSdkError('REQUEST_ABORTED')
        }
      } finally { this.waiters-- }
    }
    if (record.status !== 'running') await record.done
    return this.statusPayload(record, legacy)
  }

  private statusPayload(record: RunRecord, legacy: boolean) {
    return {
      runId: record.runId,
      ...(legacy ? { workflowId: record.composeId } : { composeId: record.composeId }),
      status: record.status,
      depth: record.depth,
      ...(record.parentTaskId !== undefined ? { parentTaskId: record.parentTaskId } : {}),
      steps: { started: record.started, settled: record.settled, queued: record.waiting },
      taskIds: [...record.taskIds],
      ...(record.journalRunId !== undefined && record.journalRunId !== record.runId ? { journalRunId: record.journalRunId } : {}),
      ...(record.resultJson !== undefined ? { result: boundPreview(record.resultJson), ...(record.resultTruncated ? { resultTruncated: true } : {}) } : {}),
      ...(record.workflow ? { workflow: {
        ...(record.workflow.snapshot ? { snapshot: record.workflow.snapshot } : {}),
        ...(record.workflow.result !== undefined ? { result: record.workflow.result } : {}),
      } } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
    }
  }

  private publishRun(record: RunRecord, phase: 'started' | 'progress' | 'completed'): Promise<void> {
    const status = record.status
    const item: ToolCallItem = {
      id: record.itemId, type: 'toolCall', kind: 'mcp', title: `Compose · ${record.composeId}`,
      mcp: { server: 'anureo-swarm', tool: 'compose_run' },
      status: status === 'incomplete' ? 'failed' : status,
      startedAt: record.startedAt,
      ...(record.parentTaskId ? { parentItemId: record.parentTaskId } : {}),
      extensions: { swarm: { compose: {
        composeId: record.composeId, runId: record.runId, status,
        steps: { started: record.started, settled: record.settled, queued: record.waiting },
        ...(record.journalRunId ? { journalRunId: record.journalRunId } : {}),
        ...(record.error ? { errorCode: record.error.code } : {}),
        ...(record.workflow ? { workflow: {
          graph: record.workflow.graph,
          ...(phase === 'completed' && record.workflow.source !== undefined ? { source: record.workflow.source } : {}),
          ...(record.workflow.snapshot ? { snapshot: {
            seq: record.workflow.snapshot.seq,
            status: record.workflow.snapshot.status,
            nodes: Object.fromEntries(Object.entries(record.workflow.snapshot.nodes).map(([nodeId, state]) => [
              nodeId, { status: state.status, ...(state.code ? { code: state.code } : {}) },
            ])),
          } } : {}),
          ...(record.workflow.result !== undefined ? { result: record.workflow.result } : {}),
        } } : {}),
      } } },
    }
    const emit = async () => {
      if (phase === 'progress') {
        await this.deps.sink.emit({ type: 'item/delta', payload: { itemId: item.id, kind: 'patch', value: item as JsonValue } }, { turnId: record.turnId })
      } else {
        await this.deps.sink.emit({ type: phase === 'started' ? 'item/started' : 'item/completed', payload: { item } }, { turnId: record.turnId })
      }
    }
    record.events = record.events.then(emit, emit)
    return record.events
  }

  /** One admitted step: queue bounds, concurrency slot, pooled bee, then BeeManager delegation. */
  private async step(step: ComposeStep, record: RunRecord, workflowNodeId?: string, harness?: string): Promise<TurnResult> {
    if (this.turnEnded()) throw turnEndedError()
    if (record.waiting >= this.options.limits.maxQueueDepthPerRun) throw new HarnessSdkError('SWARM_COMPOSE_QUEUE_FULL', `More than ${this.options.limits.maxQueueDepthPerRun} steps of this run are waiting for admission`)
    if (record.started + record.waiting >= this.options.limits.maxStepsPerRun) throw new HarnessSdkError('SWARM_COMPOSE_STEP_LIMIT', `This run already started or queued ${this.options.limits.maxStepsPerRun} steps`)
    record.waiting++
    let admitted = false
    let lease: ComposeBeeLease | undefined
    try {
      await this.publishRun(record, 'progress')
      await this.slot()
      record.waiting--
      admitted = true
      if (this.turnEnded()) throw turnEndedError()
      record.started++
      await this.publishRun(record, 'progress')
      const profile = step.profile
      if (profile && (step.role !== undefined || step.name !== undefined || harness !== undefined || step.model !== undefined || step.instructions !== undefined)) {
        throw new HarnessSdkError('SWARM_INVALID_PROFILE', 'A fixed profile step cannot also set role, name, harness, model or instructions')
      }
      // A profile step's route follows the profile ID, as with bee_create; the bee takes its name from the profile.
      const role = profile ? profile.id : step.role ?? this.deps.defaultStepRole ?? 'compose'
      const backend = harness === undefined ? this.deps.resolveBackend(role) : this.workflowBackend(harness)
      const poolKey = poolKeyFor(backend, step.model, step.instructions, profile)
      lease = await this.pool!.acquire({
        role,
        name: profile ? profile.id : step.name ?? (step.role ? `compose-${role}` : 'compose'),
        ...(step.model !== undefined ? { model: step.model } : {}),
        ...(step.instructions !== undefined ? { instructions: step.instructions } : {}),
        ...(profile ? { profile } : {}),
      }, poolKey, backend, this.ended.signal)
      const handle = this.deps.members.composeDelegate(lease.beeId, {
        task: step.prompt,
        ...(step.context !== undefined ? { context: step.context } : {}),
        ...(step.constraints !== undefined ? { constraints: step.constraints } : {}),
        ...(step.expectedOutput !== undefined ? { expectedOutput: step.expectedOutput } : {}),
        ...(step.outputSchema !== undefined ? { outputSchema: step.outputSchema } : {}),
        ...(step.approvalMode !== undefined ? { approvalMode: step.approvalMode } : {}),
      }, { runId: record.runId, runItemId: record.itemId, composeId: record.composeId, legacy: record.legacy, ...(record.parentTaskId !== undefined ? { parentTaskId: record.parentTaskId } : {}), ...(workflowNodeId !== undefined ? { workflowNodeId } : {}), depth: record.depth })
      record.taskIds.add(handle.taskId)
      const outcome = await handle.outcome
      record.settled++
      return outcome.result ?? { status: 'failed', text: '', items: [], error: { code: 'SWARM_MEMBER_OUTCOME_UNKNOWN', message: 'The step task settled without a result', retryable: false, outcomeUnknown: true } }
    } finally {
      if (!admitted) record.waiting--
      lease?.release()
      if (admitted) this.releaseSlot()
      await this.publishRun(record, 'progress')
    }
  }

  private async slot(): Promise<void> {
    if (this.turnEnded()) throw turnEndedError()
    if (this.running < this.options.limits.maxConcurrentSteps) { this.running++; return }
    // A resolved waiter owns the slot even when the turn stops before it resumes.
    await new Promise<void>((resolve, reject) => this.slotWaiters.push({ resolve, reject }))
  }

  private releaseSlot() {
    const waiter = this.slotWaiters.shift()
    if (waiter) waiter.resolve()
    else this.running = Math.max(0, this.running - 1)
  }

  private workflowBackend(harness: string): MemberBackend {
    const resolve = this.options.workflowBackend
    if (!resolve) throw new HarnessSdkError('HARNESS_UNAVAILABLE', `Workflow harness '${harness}' is unavailable`)
    return { client: resolve(harness), route: { kind: 'member', key: harness }, workflowOnly: true }
  }

  /** Façade Client bound to one run; agent()/beer() with it execute as bees. */
  client(record: RunRecord, workflowNodeId?: string, options?: { profile?: ComposeProfileRef; harness?: string }): Client {
    const runner = this
    const delegate: SwarmComposeDelegate = {
      run: { runId: record.runId, depth: record.depth },
      get outputSchemaAdvertised() { return runner.options.outputSchema },
      turnEnded: () => runner.turnEnded(),
      step: step => runner.step(step, record, workflowNodeId),
    }
    const client = {
      // Journal keys include this identity, so old checkpoints must still hash to it.
      identity: { adapterId: 'swarm-workflow', runtimeConfigId: `swarm-workflow:${record.composeId}` },
      inputHookRevision: undefined,
      initialize: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
      openSession: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
      dispose: async () => {},
      sessions: {
        create: async (open: { cwd?: string; model?: string; instructions?: string; permissionMode?: string; config?: unknown }) => this.façadeSession(record, open, workflowNodeId, options),
        resume: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
        fork: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
      },
      [swarmComposeClient]: delegate,
    }
    return client as unknown as Client
  }

  private façadeSession(record: RunRecord, open: { cwd?: string; model?: string; instructions?: string; permissionMode?: string; config?: unknown }, workflowNodeId?: string, options?: { profile?: ComposeProfileRef; harness?: string }): object {
    if (open.permissionMode !== undefined) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'permissionMode is owned by the swarm session')
    if (open.config !== undefined) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'config is owned by the swarm session')
    if (open.cwd !== undefined && open.cwd !== this.deps.params.cwd) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'cwd is fixed to the swarm session working directory')
    const capabilities = { input: {}, turn: { inputModalities: ['text'] as const, ...(this.options.outputSchema ? { outputSchema: true } : {}) } }
    return {
      capabilities,
      submit: async (turn: SubmitOptions) => {
        if (typeof turn.input !== 'string') throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'Compose sessions accept a plain text prompt')
        const result = await this.step({ prompt: turn.input, model: open.model, instructions: open.instructions, profile: options?.profile, outputSchema: turn.outputSchema, approvalMode: turn.approvalMode }, record, workflowNodeId, options?.harness)
        return { result: async () => result }
      },
      close: async () => {},
      dispose: async () => {},
    }
  }
}
