// Compose execution for one swarm session: runs, step admission, façade clients and tool dispatch.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessSdkError, sdkError, type Client, type SessionEventSink, type TurnResult } from '@anureo/sdk'
import type { JsonSchema, JsonValue, SessionOpenParams, ToolCallItem } from '@anureo/protocol'
import { runDurable } from '@anureo/compose'
import { toJSONSchema } from 'zod'
import type { BeeManager } from '../bee-manager'
import type { MemberBackend } from '../models'
import { ComposePool, poolKeyFor, type ComposeBeeLease } from './pool'
import { parseComposeTool, COMPOSE_TOOLS, MEMBER_COMPOSE_TOOLS } from './tools'
import type { ParsedSwarmComposeOptions, SwarmComposeRegistration } from './types'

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
  context?: string
  constraints?: string
  expectedOutput?: string
  outputSchema?: JsonSchema
}

/** Keep the shared symbol key for existing authoring packages. */
export const swarmComposeClient: unique symbol = Symbol.for('anureo.adapter-swarm/swarm-workflow-client')
export interface SwarmComposeDelegate {
  readonly run: { runId: string; depth: number }
  readonly outputSchemaAdvertised: boolean
  turnEnded(): boolean
  step(step: ComposeStep): Promise<TurnResult>
}

const turnEndedError = () => new HarnessSdkError('SWARM_WORKFLOW_TURN_ENDED', 'The outer turn ended; queued Compose steps were cancelled')
const RESULT_PREVIEW_BYTES = 16 * 1024
const RESULT_JSON_BYTES = 64 * 1024

/** Host directives use /compose or its legacy /workflow alias. */
export type ComposeDirective = { kind: 'list' } | { kind: 'run'; composeId: string; args?: unknown; resumeFrom?: string }

export function parseComposeDirective(text: string): ComposeDirective | 'invalid' | undefined {
  if (!/^\/(?:compose|workflow)(?=\s|$)/.test(text)) return undefined
  const match = /^\/(?:compose|workflow)[ \t]+(list|run|resume)(?:[ \t]+([\s\S]*))?$/.exec(text.trim())
  if (!match) return 'invalid'
  const [, verb, raw = ''] = match
  if (verb === 'list') return raw.trim() ? 'invalid' : { kind: 'list' }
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
  private pool?: ComposePool
  private ended = new AbortController()
  private running = 0
  private readonly slotWaiters: Array<{ resolve: () => void; reject: (error: HarnessSdkError) => void }> = []
  private waiters = 0
  private closed = false
  private turnId?: string

  constructor(private readonly deps: {
    members: BeeManager
    params: SessionOpenParams
    sink: SessionEventSink
    options: ParsedSwarmComposeOptions
    resolveBackend: (role: string) => MemberBackend
    defaultStepRole?: string
  }) {}

  get options() { return this.deps.options }

  turnEnded(): boolean { return this.closed || this.ended.signal.aborted }

  beginTurn(turnId: string) {
    this.turnId = turnId
    this.ended = new AbortController()
    this.pool ??= new ComposePool({
      createBee: spec => this.deps.members.createComposeBee(spec),
      closeBee: beeId => this.deps.members.closeComposeBee(beeId),
      beeSlots: this.deps.members.beeSlots,
    })
  }

  stopTurn(): void {
    this.ended.abort()
    for (const waiter of this.slotWaiters.splice(0)) waiter.reject(turnEndedError())
  }

  /** Cancel queued steps, await run settlement, then close idle pooled bees. */
  async settleTurn(): Promise<void> {
    if (!this.pool && this.runs.size === 0) return
    this.stopTurn()
    await Promise.allSettled([...this.runs.values()].map(record => record.done))
    const pool = this.pool
    this.pool = undefined
    this.turnId = undefined
    await pool?.settle()
    const terminal = [...this.runs.values()].filter(record => record.status !== 'running')
    for (const record of terminal.slice(0, Math.max(0, terminal.length - 64))) this.runs.delete(record.runId)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.settleTurn()
  }

  /** Start a run and return its runId; the run itself settles through record.done. */
  async start(composeId: string, args: unknown, trigger: RunTrigger, resumeFrom?: string, legacy = false): Promise<string> {
    if (!this.turnId || this.turnEnded()) throw new HarnessSdkError('SWARM_TOOLS_INACTIVE')
    const registration = this.options.registrations.find(candidate => candidate.id === composeId)
    if (!registration) throw new HarnessSdkError('SWARM_UNKNOWN_WORKFLOW')
    let depth = 0
    let parentTaskId: string | undefined
    if (trigger.kind === 'member') {
      const current = this.deps.members.currentTaskOf(trigger.beeId)
      if (!current) throw new HarnessSdkError('SWARM_WORKFLOW_MEMBER_IDLE', 'A bee may only start workflows while running one of its tasks')
      depth = current.depth + 1
      parentTaskId = current.taskId
    }
    if (depth > this.options.limits.maxDepth) throw new HarnessSdkError('SWARM_WORKFLOW_DEPTH', `Workflow nesting exceeds maxDepth ${this.options.limits.maxDepth}`)
    if (resumeFrom !== undefined && this.options.journalDirectory === undefined) {
      throw new HarnessSdkError('SWARM_WORKFLOW_RESUME_UNSUPPORTED', 'Runs without a journal directory cannot be resumed')
    }
    const runId = resumeFrom ?? randomUUID()
    const existing = this.runs.get(runId)
    if (existing) {
      if (existing.status === 'running') throw new HarnessSdkError('SWARM_WORKFLOW_RUN_ACTIVE')
      if (existing.composeId !== composeId) throw new HarnessSdkError('SWARM_INVALID_ARGUMENTS', 'resumeFrom belongs to a different workflow')
    }
    const record: RunRecord = {
      runId, composeId, itemId: randomUUID(), turnId: this.turnId, legacy, status: 'running', startedAt: new Date().toISOString(), depth,
      ...(parentTaskId !== undefined ? { parentTaskId } : {}),
      trigger: trigger.kind, ...(trigger.kind === 'member' ? { triggeredBy: trigger.beeId } : {}),
      taskIds: new Set(), started: 0, waiting: 0, settled: 0, done: Promise.resolve(), events: Promise.resolve(),
    }
    this.runs.set(runId, record)
    record.done = this.execute(record, registration, args, resumeFrom)
    return runId
  }

  private async execute(record: RunRecord, registration: SwarmComposeRegistration, argsInput: unknown, resumeFrom?: string): Promise<void> {
    try {
      await this.publishRun(record, 'started')
      if (this.turnEnded()) throw turnEndedError()
      // A resumed run inherits the source run's input from its manifest; the directive
      // carries no args. Hosts that never configured a journal directory share the
      // OS-temp default written at dispatch time.
      if (resumeFrom !== undefined) {
        const storageRoot = this.options.journalDirectory ?? join(tmpdir(), 'anureo-swarm-workflows')
        try {
          const manifest = JSON.parse(await readFile(join(storageRoot, resumeFrom, 'run.json'), 'utf8')) as { identity?: { input?: unknown } }
          argsInput = manifest.identity?.input ?? null
        } catch {
          record.status = 'failed'
          record.error = { code: 'SWARM_WORKFLOW_RESUME_NOT_FOUND', message: `cannot read the source run manifest for ${resumeFrom}` }
          return
        }
      }
      if (registration.argsSchema !== undefined) {
        const parsed = registration.argsSchema.safeParse(argsInput ?? null)
        if (!parsed.success) {
          record.status = 'failed'
          record.error = { code: 'SWARM_INVALID_WORKFLOW_ARGS', message: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 2000) || 'args rejected by the Compose schema' }
          return
        }
        argsInput = parsed.data
      }
      const outcome = await runDurable({
        name: registration.id,
        revision: registration.revision,
        input: (argsInput ?? null) as JsonValue,
        ...(resumeFrom === undefined ? { runId: record.runId } : {}),
        // The durable workflow contract requires a storage root; hosts that did not
        // configure one get an OS-temp default so runs stay resumable within the host.
        directory: this.options.journalDirectory ?? join(tmpdir(), 'anureo-swarm-workflows'),
        ...(resumeFrom !== undefined && this.options.journalDirectory !== undefined ? { resumeFrom: { directory: this.options.journalDirectory, runId: resumeFrom } } : {}),
      }, async () => await registration.run(argsInput as never, {
        client: this.client(record),
        cwd: this.deps.params.cwd,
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
      const error = sdkError(cause, 'SWARM_WORKFLOW_FAILED')
      record.status = this.turnEnded() || error.code === 'SWARM_WORKFLOW_TURN_ENDED' ? 'interrupted' : 'failed'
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
    const runId = await this.start(directive.composeId, directive.args ?? null, { kind: 'host' }, directive.resumeFrom, legacy)
    const record = this.runs.get(runId)!
    await record.done
    const payload = this.statusPayload(record, legacy)
    if (record.status === 'failed') {
      return { status: 'failed', text: JSON.stringify(payload), items: [], error: { code: record.error?.code ?? 'SWARM_WORKFLOW_FAILED', message: record.error?.message ?? 'The Compose run failed', retryable: false, outcomeUnknown: false } }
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
    const { name, legacy, args } = parseComposeTool(tool, input, trigger.kind === 'main' ? COMPOSE_TOOLS : MEMBER_COMPOSE_TOOLS)
    if (name === 'compose_list') return this.list(legacy)
    if (name === 'compose_run') {
      const composeId = String(args.composeId)
      const runId = await this.start(composeId, args.args ?? null, trigger, typeof args.resumeFrom === 'string' ? args.resumeFrom : undefined, legacy)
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
    if (!record) throw new HarnessSdkError('SWARM_UNKNOWN_WORKFLOW_RUN')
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
  private async step(step: ComposeStep, record: RunRecord): Promise<TurnResult> {
    if (this.turnEnded()) throw turnEndedError()
    if (record.waiting >= this.options.limits.maxQueueDepthPerRun) throw new HarnessSdkError('SWARM_WORKFLOW_QUEUE_FULL', `More than ${this.options.limits.maxQueueDepthPerRun} steps of this run are waiting for admission`)
    if (record.started + record.waiting >= this.options.limits.maxStepsPerRun) throw new HarnessSdkError('SWARM_WORKFLOW_STEP_LIMIT', `This run already started or queued ${this.options.limits.maxStepsPerRun} steps`)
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
      const role = step.role ?? this.deps.defaultStepRole ?? 'compose'
      const backend = this.deps.resolveBackend(role)
      const poolKey = poolKeyFor(backend, step.model, step.instructions)
      lease = await this.pool!.acquire({
        role,
        name: step.name ?? (step.role ? `compose-${role}` : 'compose'),
        ...(step.model !== undefined ? { model: step.model } : {}),
        ...(step.instructions !== undefined ? { instructions: step.instructions } : {}),
      }, poolKey, backend, this.ended.signal)
      const handle = this.deps.members.composeDelegate(lease.beeId, {
        task: step.prompt,
        ...(step.context !== undefined ? { context: step.context } : {}),
        ...(step.constraints !== undefined ? { constraints: step.constraints } : {}),
        ...(step.expectedOutput !== undefined ? { expectedOutput: step.expectedOutput } : {}),
        ...(step.outputSchema !== undefined ? { outputSchema: step.outputSchema } : {}),
      }, { runId: record.runId, runItemId: record.itemId, composeId: record.composeId, legacy: record.legacy, ...(record.parentTaskId !== undefined ? { parentTaskId: record.parentTaskId } : {}), depth: record.depth })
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

  /** Façade Client bound to one run; agent()/beer() with it execute as bees. */
  client(record: RunRecord): Client {
    const runner = this
    const delegate: SwarmComposeDelegate = {
      run: { runId: record.runId, depth: record.depth },
      get outputSchemaAdvertised() { return runner.options.outputSchema },
      turnEnded: () => runner.turnEnded(),
      step: step => runner.step(step, record),
    }
    const client = {
      // Journal keys include this identity, so old checkpoints must still hash to it.
      identity: { adapterId: 'swarm-workflow', runtimeConfigId: `swarm-workflow:${record.composeId}` },
      inputHookRevision: undefined,
      initialize: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
      openSession: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
      dispose: async () => {},
      sessions: {
        create: async (open: { cwd?: string; model?: string; instructions?: string; permissionMode?: string; config?: unknown }) => this.façadeSession(record, open),
        resume: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
        fork: async () => { throw new HarnessSdkError('CAPABILITY_UNSUPPORTED') },
      },
      [swarmComposeClient]: delegate,
    }
    return client as unknown as Client
  }

  private façadeSession(record: RunRecord, open: { cwd?: string; model?: string; instructions?: string; permissionMode?: string; config?: unknown }): object {
    if (open.permissionMode !== undefined) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'permissionMode is owned by the swarm session')
    if (open.config !== undefined) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'config is owned by the swarm session')
    if (open.cwd !== undefined && open.cwd !== this.deps.params.cwd) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'cwd is fixed to the swarm session working directory')
    const capabilities = { input: {}, turn: { inputModalities: ['text'] as const, ...(this.options.outputSchema ? { outputSchema: true } : {}) } }
    return {
      capabilities,
      submit: async (options: { input: string | unknown[]; outputSchema?: JsonSchema }) => {
        if (typeof options.input !== 'string') throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'Compose sessions accept a plain text prompt')
        const result = await this.step({ prompt: options.input, model: open.model, instructions: open.instructions, ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema } : {}) }, record)
        return { result: async () => result }
      },
      close: async () => {},
      dispose: async () => {},
    }
  }
}
