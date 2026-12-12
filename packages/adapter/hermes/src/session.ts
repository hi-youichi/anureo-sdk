import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { HarnessSdkError, type BackendSession, type SessionEventSink, type SessionMethod } from '@anureo/sdk'
import { assertRequest, type AhpRequestMap, type AhpResultMap, type Capabilities, type GoalState, type SessionBinding, type SessionOpenParams, type SessionState } from '@anureo/protocol'
import { attachGateway, type AttachMode } from './attach'
import { HermesRpc, type ServerRequest } from './rpc'
import { array, describe, event as nativeEvent, identity, integer, object, protocolError, publicReceipt, receipt, type Description, type NativeEvent, type NativeObject, type Receipt } from './native'
import { HermesTurn, sessionUsage } from './events'
import { HermesInteractions } from './interactions'
import { isHermesEffort, type HermesAdapterOptions } from './options'
import { hermesGoal } from './goals'
import { hermesProviderModelId, isHermesProviderModelId, readHermesProviderModelId } from './model-selection'

/** Return a fresh native capability snapshot for HermesAdapter.initialize and each HermesSession. */
export function hermesCapabilities(reasoning = false, goals = false): Capabilities {
  return {
    ...(goals ? { goal: { actions: ['set', 'clear', 'pause', 'resume'] } } : {}),
    session: { resume: true, fork: [], revert: [], history: false },
    input: { delivery: ['native'], interrupt: { targets: ['turn'], reportsPendingInputs: false } },
    turn: { outputSchema: false, overrides: [], inputModalities: ['text'] },
    interactions: ['approval', 'userInput'], config: { options: [{ id: 'model', scope: 'session', schema: { type: 'string', minLength: 1 } }, ...(reasoning ? [{ id: 'effort', scope: 'session' as const, schema: { type: 'string', minLength: 1 } }] : [])] },
  }
}
/**
 * Internal BackendSession owned by HermesAdapter.openSession and adopted by OutputSession.open.
 * Reconcile durable admissions and replay before releasing live traffic; native acceptance and turn
 * completion remain independent. The owner must dispose this observation, including after open fails.
 */
export class HermesSession implements BackendSession {
  /** Native session capabilities read by OutputSession before it applies any structured-output fallback. */
  readonly capabilities = hermesCapabilities()
  /** SDK identity augmented with the native reference after snapshot validation. */
  binding: SessionBinding

  /** Set up local observation state for HermesAdapter.openSession. Call open before dispatching native requests. */
  constructor({ params, sink, options, profileId, goals, released }: {
    params: SessionOpenParams
    sink: SessionEventSink
    options: HermesAdapterOptions
    profileId: string
    goals: boolean
    /** Remove this handle from HermesAdapter's tracked sessions when local disposal finishes. */
    released: () => void
  }) {
    this.params = params
    this.sink = sink
    this.options = options
    this.profileId = profileId
    this.goals = goals
    this.released = released
    this.binding = structuredClone(params.binding)
    this.effort = typeof params.config?.effort === 'string' ? params.config.effort : undefined
    this.model = params.model ?? (typeof params.config?.model === 'string' ? params.config.model : undefined)
    this.interactions = new HermesInteractions({ sessionId: () => this.nativeId, rpc: () => this.channel(), ready: () => this.ready(), sink,
      turnId: (epoch, generation) => [...this.turns.values()].find(value => value.epoch === epoch && value.generation === generation)?.id,
      epoch: () => this.description!.epoch, options })
  }
  /** Supply OutputSession with the native attachment snapshot, including active turns restored from pending rows. */
  get state(): SessionState {
    const selection = this.model && this.provider ? hermesProviderModelId(this.provider, this.model) ?? this.model : this.model
    return { binding: this.binding, status: this.disposed ? 'closed' : 'ready', config: { ...(selection ? { model: selection } : {}), ...(this.effort ? { effort: this.effort } : {}) }, capabilities: this.capabilities,
      capabilityRevision: 0, activeTurnIds: [...this.turns.values()].filter(value => !value.terminal).map(value => value.id),
      ...(this.model ? { model: this.model } : {}), ...(this.title ? { metadata: { title: this.title } } : {}),
      ...(this.goal ? { goal: this.goal } : {}) }
  }
  /**
   * HermesAdapter.openSession awaits connection, creation/resume, snapshot projection and held events.
   * Reject native/validation/publication failures; the adapter disposes partial setup before rethrowing.
   */
  async open(): Promise<void> {
    await this.connect(this.options.startup ?? 'start')
    const rpc = this.channel()
    const snapshot = await this.openSnapshot(rpc)
    await this.snapshot(snapshot)
    this.cursor = { epoch: identity(snapshot.replay_epoch), sequence: integer(snapshot.last_sequence) }
    await this.readGoal(rpc, false)
    await this.flush('contiguous')
    this.holding = false
  }
  /**
   * Handle a native submission, interrupt or observation close for OutputSession.execute. A queued
   * receipt confirms admission, and a later native claim publishes its turn binding. Interrupt
   * acknowledges the targeted generation, while turn completion arrives through the sink.
   * Close attempts detach and disposes local observation with execution stop unconfirmed.
   * Reject invalid bindings, unsupported requests and native failures with their outcome uncertainty.
   */
  async execute<M extends SessionMethod>(method: M, params: AhpRequestMap[M]): Promise<AhpResultMap[M]> {
    assertRequest(method, params)
    if (params.sessionId !== this.binding.sessionId) throw new HarnessSdkError('SESSION_BINDING_MISMATCH')
    switch (method) {
      case 'input/submit': return await this.submit(params as AhpRequestMap['input/submit']) as AhpResultMap[M]
      case 'session/config/set': return await this.setConfig(params as AhpRequestMap['session/config/set']) as AhpResultMap[M]
      case 'session/close': return await this.closeObservation() as AhpResultMap[M]
      case 'turn/interrupt': return await this.interrupt(params as AhpRequestMap['turn/interrupt']) as AhpResultMap[M]
      case 'goal/set':
      case 'goal/clear':
      case 'goal/pause':
      case 'goal/resume':
        return await this.controlGoal(method, params as AhpRequestMap['goal/set' | 'goal/clear' | 'goal/pause' | 'goal/resume']) as AhpResultMap[M]
      default: throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
    }
  }

  private async readGoal(rpc: HermesRpc, publish: boolean): Promise<boolean> {
    if (!this.goals) return false
    const revision = this.goalRevision
    let reply: NativeObject
    try { reply = object(await rpc.request('session.control.read', { session_id: this.nativeId })) }
    catch (cause) {
      if (cause instanceof HarnessSdkError && ['METHOD_NOT_FOUND', 'CAPABILITY_UNSUPPORTED', 'AUTHORIZATION_FAILED'].includes(cause.code)) {
        this.goals = false
        delete this.capabilities.goal
        if (publish) await this.sink.emit({ type: 'session/state', payload: this.state })
      }
      return false
    }
    if (revision !== this.goalRevision) return true
    const goal = hermesGoal(reply.goal, this.goal?.goal?.completionTurnId as string | undefined)
    if (publish) await this.publishGoal(goal)
    else this.goal = goal
    return true
  }

  private async publishGoal(goal: GoalState): Promise<void> {
    this.goalRevision++
    if (isDeepStrictEqual(goal, this.goal)) return
    this.goal = goal
    await this.sink.emit({ type: 'session/goal', payload: goal })
  }

  private async controlGoal(method: 'goal/set' | 'goal/clear' | 'goal/pause' | 'goal/resume',
    params: AhpRequestMap['goal/set' | 'goal/clear' | 'goal/pause' | 'goal/resume']): Promise<GoalState> {
    await this.ready()
    if (!this.goals) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
    const requested = 'goal' in params ? params.goal : undefined
    const objective = typeof requested?.objective === 'string' ? requested.objective.trim() : ''
    if (method === 'goal/set' && !objective) throw new HarnessSdkError('INVALID_PARAMS')
    const command = method === 'goal/set' ? `-- ${objective}` : method.slice('goal/'.length)
    const revision = this.goalRevision
    // The gateway's command path owns subsequent Goal continuations. The classic CLI
    // session.automation path delegates them to its caller.
    const result = object(await this.channel().request('command.dispatch', {
      session_id: this.nativeId, name: 'goal', arg: command,
    }, true))
    if (method === 'goal/set' && result.type !== 'send') throw new HarnessSdkError('GOAL_OPERATION_FAILED', 'Hermes declined the Goal operation')
    const observed = await this.readGoal(this.channel(), true)
    if (result.type === 'send') {
      if (typeof result.message !== 'string' || !result.message.trim()) {
        throw new HarnessSdkError('GOAL_KICKOFF_FAILED', 'Hermes did not supply the Goal kickoff prompt')
      }
      const context = typeof requested?.context === 'string' ? `<cowork_context>\n${requested.context}\n</cowork_context>\n` : ''
      await this.submitGoalKickoff(params.requestId, context + result.message)
    }
    if (!this.goal || !observed && this.goalRevision === revision) throw new HarnessSdkError('RESULT_UNKNOWN', 'Hermes Goal state could not be confirmed', false, true)
    return this.goal
  }

  private async submitGoalKickoff(requestId: string, prompt: string): Promise<void> {
    const submissionId = `goal:${requestId}`
    const input = this.retainInput({ submissionId, input: [{ type: 'text', text: prompt }] }, true)
    try {
      const receipt = await this.submitReceipt(submissionId, input)
      await this.associate(receipt, submissionId)
      if (input.rejected) throw new HarnessSdkError('INPUT_CANCELLED')
    } catch (cause) {
      if (cause instanceof HarnessSdkError && !cause.outcomeUnknown) {
        input.rejected = true
        throw new HarnessSdkError('GOAL_KICKOFF_FAILED', 'Goal was saved but Hermes did not start it')
      }
      throw cause
    } finally {
      input.acknowledged = true
      this.releaseSettledInput(input, input.admission ? this.turns.get(input.admission.id)?.terminal : false)
    }
  }
  /** Idempotently abort local work, drop retained evidence and release adapter tracking; native execution is left running. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true; this.abort.abort(); this.rpc?.dispose(); this.held = []; this.heldBytes = 0
    for (const input of this.submissions.values()) this.releaseInput(input)
    this.submissions.clear(); this.turns.clear(); this.retired.clear()
    this.released()
  }

  /** Model/reasoning edits affect only this native session's frozen policy. */
  private async setConfig(params: AhpRequestMap['session/config/set']): Promise<SessionState> {
    const keys = Object.keys(params.patch)
    const model = params.patch.model, effort = params.patch.effort
    if (!keys.length || keys.some(key => key !== 'model' && key !== 'effort')
      || model !== undefined && (typeof model !== 'string' || !model || model.length > 4096
        || /\s|["'\\\x00]/.test(model) || model.startsWith('-') || model === 'reset')
      || effort !== undefined && !isHermesEffort(effort)) throw new HarnessSdkError('INVALID_PARAMS')
    if (effort !== undefined && !this.description?.createParameters.includes('reasoning')) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
    if ([...this.turns.values()].some(turn => !turn.terminal)) throw new HarnessSdkError('SESSION_BUSY')
    await this.ready()
    // Canonical sessions are edited through revision/generation-fenced mutations,
    // not the legacy TUI config.set surface. Refresh the snapshot without sending input.
    const snapshot = object(await this.channel().request('session.resume', { session_id: this.nativeId, omit_messages: true }))
    await this.snapshot(snapshot)
    if (snapshot.running === true) throw new HarnessSdkError('SESSION_BUSY')
    const operation = model !== undefined ? 'model' : 'reasoning'
    const payload = model !== undefined ? { ...this.modelParameters(model), ...(effort !== undefined ? { reasoning: effort } : {}) } : { effort }
    const result = object(await this.channel().request('session.mutate', {
      session_id: this.nativeId, request_id: params.requestId,
      expected_revision: integer(snapshot.revision), expected_generation: integer(snapshot.execution_generation),
      operation, payload,
    }, true))
    if (result.status === 'confirmation_required') throw new HarnessSdkError('MODEL_CONFIRMATION_REQUIRED', 'The native model selection requires confirmation')
    if (result.session_id !== this.nativeId || result.operation !== operation) throw protocolError()
    integer(result.revision)
    try {
      const info = object(await this.channel().request('session.info', { session_id: this.nativeId }))
      if (info.profile_id !== this.profileId) throw protocolError()
      this.model = identity(info.model)
      this.provider = this.providerModels ? this.nativeProvider(info) : undefined
      if (this.description?.createParameters.includes('reasoning') && isHermesEffort(info.reasoning_effort)) this.effort = info.reasoning_effort
    } catch { throw new HarnessSdkError('RESULT_UNKNOWN', 'Model mutation was committed but its state could not be read', false, true) }
    const state = this.state
    await this.sink.emit({ type: 'session/state', payload: state })
    return state
  }

  private nativeId = ''
  private rpc?: HermesRpc
  private description?: Description
  private subscriptionId = ''
  private cursor = { epoch: '', sequence: 0 }
  private readonly submissions = new Map<string, Submission>()
  private submissionBytes = 0
  private readonly turns = new Map<string, HermesTurn>()
  private readonly retired = new Set<string>()
  private readonly interactions: HermesInteractions
  private holding = true
  private held: Array<NativeEvent | ServerRequest> = []
  private heldBytes = 0
  private recovery?: Promise<void>
  private readonly ownerRecoveries: number[] = []
  private disposed = false
  private readonly abort = new AbortController()
  private title?: string
  private model?: string
  private provider?: string
  private effort?: string

  /**
   * Ask a connected owner to detach, then release local observation. Report an unconfirmed detach
   * through the diagnostic callback. A callback exception rejects close before disposal.
   */
  private async closeObservation(): Promise<AhpResultMap['session/close']> {
    try {
      if (this.channel().connected) await this.channel().request('session.detach', { session_id: this.nativeId, subscription_id: this.subscriptionId })
    } catch { this.options.diagnostic?.('HERMES_DETACH_UNCONFIRMED') }
    await this.dispose()
    return { closed: true, observationClosed: true, executionStopped: 'unconfirmed' }
  }
  /**
   * After channel recovery, interrupt only a live turn in the current authority. Verify the ACK
   * against the original turn, which may have completed while the request was in flight.
   */
  private async interrupt(request: AhpRequestMap['turn/interrupt']): Promise<AhpResultMap['turn/interrupt']> {
    await this.ready()
    const turn = [...this.turns.values()].find(value => value.id === request.turnId)
    if (!turn || turn.terminal || turn.epoch !== this.description!.epoch) throw new HarnessSdkError('TURN_NOT_ACTIVE')
    const response = object(await this.channel().request('session.interrupt', { session_id: this.nativeId, execution_generation: turn.generation }, true))
    const ref = object(response.ref)
    if (ref.session_id !== this.nativeId || ref.profile_id !== this.profileId || response.execution_generation !== turn.generation || response.authority_epoch !== turn.epoch) throw protocolError()
    return { accepted: true, turnId: turn.id }
  }
  /** Request the initial attachment snapshot. Only creation sends editor configuration, after capability discovery. */
  private async openSnapshot(rpc: HermesRpc): Promise<NativeObject> {
    if (this.params.mode === 'new') return object(await rpc.request('session.create', this.createParameters(), true))
    if (this.binding.nativeRef?.provider !== 'hermes') throw new HarnessSdkError('SESSION_BINDING_MISMATCH')
    return object(await rpc.request('session.resume', { session_id: identity(this.binding.nativeRef.value), omit_messages: true }))
  }
  /** Preserve omission of toolsets/model and opt into ACP only for explicitly supplied session MCP servers. */
  private createParameters(): NativeObject {
    if (this.options.toolsets !== undefined && !this.description!.createParameters.includes('toolsets')) throw new HarnessSdkError('HERMES_GATEWAY_UNSUPPORTED', 'Hermes gateway does not support explicit toolsets')
    const params: NativeObject = { request_id: this.params.requestId, source: 'tool', cwd: this.params.cwd }
    if (this.params.mcpServers !== undefined) {
      if (!this.description!.editorMcp) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
      // The gateway accepts session-scoped MCP only on its editor (ACP) surface.
      params.source = 'acp'
      params.editor = { edit_approval_policy: 'ask', mcp_servers: this.params.mcpServers.map(server => server.type === 'stdio'
        ? { name: server.name, command: server.command, args: server.args ?? [], env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })) }
        : { type: 'http', name: server.name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) }) }
    }
    if (this.options.toolsets !== undefined) params.toolsets = [...this.options.toolsets]
    if (this.model !== undefined) Object.assign(params, this.modelParameters(this.model))
    if (this.effort !== undefined) {
      if (!this.description!.createParameters.includes('reasoning')) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
      params.reasoning = this.effort
    }
    if (this.description!.createParameters.includes('client')) params.client = { name: 'anureo-sdk', version: '0.2.0' }
    return params
  }

  private get providerModels(): boolean {
    return this.options.providerQualifiedModels === true && this.description?.createParameters.includes('provider') === true
  }

  private modelParameters(id: string): { model: string; provider?: string } {
    if (!this.options.providerQualifiedModels || !isHermesProviderModelId(id)) return { model: id }
    if (!this.providerModels) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
    const selection = readHermesProviderModelId(id)
    if (!selection) throw new HarnessSdkError('INVALID_PARAMS')
    return selection
  }

  private nativeProvider(info: NativeObject): string | undefined {
    return typeof info.provider === 'string' && info.provider && info.provider !== 'auto' ? info.provider : undefined
  }
  /** Require local channel setup; connectedness and recovery are checked separately by ready. */
  private channel(): HermesRpc {
    if (!this.rpc) throw new HarnessSdkError('NOT_INITIALIZED')
    return this.rpc
  }
  /**
   * Attach and describe the expected profile. HermesRpc invokes these event/request callbacks
   * serially. Process traffic only from the current channel while the session is live. The RPC
   * failure callback starts recovery or reports observation loss through sink.fail. The session
   * owns successful channels and disposes them on retry or teardown.
   */
  private async connect(mode: AttachMode): Promise<void> {
    const grant = await attachGateway(this.options, mode, this.abort.signal)
    if (this.disposed) throw new HarnessSdkError('SESSION_CLOSED')
    if (grant.profileId !== this.profileId) throw new HarnessSdkError('SESSION_BINDING_MISMATCH')
    let channel: HermesRpc | undefined
    channel = await HermesRpc.connect(grant, {
      event: async value => { if (this.rpc === channel && !this.disposed) await this.receive(value) },
      request: async value => { if (this.rpc === channel && !this.disposed) await this.serverRequest(value) },
      failure: cause => {
        if (this.rpc !== channel || this.disposed) return
        if (!recoverable(cause) || this.reconnectAttempts === 0) void this.sink.fail(cause)
        else void this.recover().catch(error => this.sink.fail(error))
      },
    }, this.options, this.abort.signal)
    if (this.disposed) { channel.dispose(); throw new HarnessSdkError('SESSION_CLOSED') }
    this.rpc = channel
    try { this.description = describe(await channel.request('runtime.describe'), grant); Object.assign(this.capabilities, hermesCapabilities(this.description.createParameters.includes('reasoning'), this.goals)) }
    catch (cause) { channel.dispose(); throw cause }
  }
  /** Reject overflow during setup or recovery because dropping held traffic would lose correlation evidence. */
  private hold(value: NativeEvent | ServerRequest): void {
    const bytes = Buffer.byteLength(JSON.stringify(value))
    if (this.held.length >= (this.options.maxEvents ?? 2048) || this.heldBytes + bytes > (this.options.maxBufferedBytes ?? 16 * 1024 * 1024)) throw new HarnessSdkError('BACKPRESSURE_EXCEEDED')
    this.held.push(value); this.heldBytes += bytes
  }
  /** RPC's request callback buffers during reconciliation, otherwise registers a nonblocking interaction. */
  private async serverRequest(request: ServerRequest): Promise<void> {
    if (this.holding) { this.hold(request); return }
    await this.interactions.serverRequest(request)
  }
  /** RPC's event callback buffers during reconciliation, otherwise awaits ordered projection. */
  private async receive(event: NativeEvent): Promise<void> {
    if (this.holding) { this.hold(event); return }
    await this.apply(event)
  }
  /** Drain held batches, including traffic arriving during awaits; only snapshot recovery tolerates replay discontinuity. */
  private async flush(continuity: ReplayContinuity, reconciling = false): Promise<void> {
    while (this.held.length) {
      const entries = this.held; this.held = []; this.heldBytes = 0
      for (const value of entries) {
        if ('method' in value) await this.interactions.serverRequest(value)
        else await this.apply(value, continuity, reconciling)
      }
    }
  }
  /** Reuse an execution only with matching authority/generation; evict terminal turns only when unacknowledged inputs cannot need them. */
  private turn(admission: string, epoch: number, generation: number): HermesTurn {
    const existing = this.turns.get(admission)
    if (existing) {
      if (existing.epoch !== epoch || existing.generation !== generation) throw protocolError()
      return existing
    }
    if (this.turns.size >= (this.options.maxExecutions ?? 128)) {
      const old = [...this.turns].find(([id, value]) => value.terminal && ![...this.submissions.values()].some(input => !input.acknowledged && (!input.admission || input.admission.id === id)))
      if (!old) throw new HarnessSdkError('BACKPRESSURE_EXCEEDED')
      this.turns.delete(old[0]); this.retired.add(old[0])
      if (this.retired.size > 1024) this.retired.delete(this.retired.values().next().value!)
    }
    const turn = new HermesTurn({ admissionId: admission, epoch, generation, sessionId: this.nativeId, sink: this.sink, options: this.options })
    this.turns.set(admission, turn)
    return turn
  }
  /**
   * Match receipt evidence to local inputs, publish bindings and project any supplied terminal result.
   * Receipts without an execution generation create no turn; unknown execution or transferred local input
   * rejects with outcome uncertainty. Snapshot, event, submit and recovery paths all use this rule.
   */
  private async associate(value: Receipt, submissionId?: string): Promise<HermesTurn | undefined> {
    const inputs = submissionId ? [[submissionId, this.submissions.get(submissionId)] as const]
      : [...this.submissions].filter(([, input]) => input.admission?.id === value.id)
    if (value.steering) {
      if (inputs.some(([, input]) => input)) throw new HarnessSdkError('HERMES_CORRELATION_UNSUPPORTED', 'A queued input was transferred by another viewer', false, true)
      return undefined
    }
    this.recordAdmission(value, inputs)
    if (value.status === 'unknown') throw new HarnessSdkError('HERMES_EXECUTION_UNKNOWN', 'Hermes execution outcome is unknown', false, true)
    if (value.generation === undefined) {
      if (value.status === 'terminal') for (const [id, input] of inputs) {
        if (!input || input.rejected) continue
        input.rejected = true
        this.releaseSettledInput(input)
        if (!input.goalKickoff) await this.sink.emit({ type: 'submission/status', payload: { submissionId: id, status: 'rejected',
          error: { code: 'INPUT_CANCELLED', message: 'Hermes input cancelled before execution', retryable: false, outcomeUnknown: false } } })
      }
      return undefined
    }
    if (this.retired.has(value.id)) return undefined
    const turn = this.turn(value.id, value.epoch, value.generation)
    await turn.start()
    for (const [id, input] of inputs) if (input && !input.goalKickoff) await turn.bind(id, input.input)
    if (value.status === 'terminal' && !turn.terminal && value.result) await turn.fromReceipt(value.result, value.outcome)
    if (turn.terminal) for (const [, input] of inputs) if (input) this.releaseSettledInput(input, true)
    return turn
  }
  /** Record evidence before publishing a binding or reporting uncertainty. A known input cannot change admissions. */
  private recordAdmission(value: Receipt, inputs: ReadonlyArray<readonly [string, Submission | undefined]>): void {
    for (const [, input] of inputs) {
      if (!input) continue
      if (input.admission && input.admission.id !== value.id) throw protocolError()
      input.admission = value
    }
  }
  /** Validate admission evidence against this observation's profile and native session. */
  private parseReceipt(value: unknown): Receipt { return receipt(value, this.profileId, this.nativeId) }
  /** Adopt validated attachment identity/metadata, then reconcile native pending rows and interactions before releasing held traffic. */
  private async snapshot(snapshot: NativeObject): Promise<void> {
    this.nativeId = identity(snapshot.session_id)
    const info = object(snapshot.info)
    const epoch = integer(snapshot.authority_epoch)
    if (epoch !== this.description!.epoch || info.profile_id !== undefined && info.profile_id !== this.profileId) throw new HarnessSdkError('SESSION_BINDING_MISMATCH')
    this.subscriptionId = identity(snapshot.subscription_id)
    this.binding = { ...this.binding, nativeRef: { provider: 'hermes', value: this.nativeId } }
    if (typeof info.title === 'string') this.title = info.title
    if (typeof info.model === 'string') this.model = info.model
    if (this.providerModels) {
      const route = typeof info.provider === 'string' ? info : object(await this.channel().request('session.info', { session_id: this.nativeId }))
      if (route.profile_id !== undefined && route.profile_id !== this.profileId) throw protocolError()
      this.provider = this.nativeProvider(route)
    }
    if (this.description?.createParameters.includes('reasoning') && isHermesEffort(info.reasoning_effort)) this.effort = info.reasoning_effort
    for (const value of array(snapshot.pending)) {
      await this.associatePending(value)
    }
    await this.interactions.snapshot(array(snapshot.prompts), snapshot.open_requests == null ? [] : array(snapshot.open_requests), epoch)
  }
  /** Trust the pending row's explicit input id only for a locally tracked submission. */
  private async associatePending(value: unknown): Promise<void> {
    const pending = this.parseReceipt(value)
    await this.associate(pending, pending.inputId && this.submissions.has(pending.inputId) ? pending.inputId : undefined)
  }
  /** Apply live or replayed traffic, advancing the cursor only after all resulting publications succeed. */
  private async apply(event: NativeEvent, continuity: ReplayContinuity = 'contiguous', reconciling = false): Promise<void> {
    const position = this.eventPosition(event)
    if (!position) return
    if (position.epoch !== this.cursor.epoch || position.sequence !== this.cursor.sequence + 1) {
      if (continuity === 'contiguous') throw new HarnessSdkError('HERMES_REPLAY_GAP', 'Hermes event sequence changed', false, true)
      await this.reportProgressGap()
    }
    const payload = event.payload
    switch (event.type) {
      case 'session.control.update': {
        const control = object(payload.control)
        if (Object.hasOwn(control, 'goal')) await this.publishGoal(hermesGoal(control.goal, this.lastObservedTurn))
        break
      }
      case 'session.info': {
        const provider = this.providerModels && typeof payload.provider === 'string' ? this.nativeProvider(payload) : this.provider
        if (typeof payload.model === 'string' && payload.model !== this.model || provider !== this.provider || this.description?.createParameters.includes('reasoning') && isHermesEffort(payload.reasoning_effort) && payload.reasoning_effort !== this.effort) {
          if (typeof payload.model === 'string') this.model = payload.model
          this.provider = provider
          if (this.description?.createParameters.includes('reasoning') && isHermesEffort(payload.reasoning_effort)) this.effort = payload.reasoning_effort
          await this.sink.emit({ type: 'session/state', payload: this.state })
        }
        if (Array.isArray(payload.pending)) for (const value of payload.pending) await this.associatePending(value)
        if (typeof payload.title === 'string') {
          this.title = payload.title
          await this.sink.emit({ type: 'session/metadata', payload: { title: payload.title } })
        }
        break
      }
      case 'approval.request':
      case 'clarify.request':
        await this.interactions.prompt({ ...payload, kind: event.type === 'approval.request' ? 'approval' : 'clarify' }, event.authority_epoch ?? this.description!.epoch)
        break
      case 'approval.settled':
      case 'clarify.settled':
        await this.interactions.settled({ wire: 'prompt', nativeId: identity(payload.prompt_id), generation: integer(payload.execution_generation), epoch: event.authority_epoch ?? this.description!.epoch }, 'resolved')
        break
      case 'request.cancel':
        await this.interactions.settled({ wire: 'request', nativeId: identity(payload.id) }, identity(payload.reason))
        break
      case 'session.usage':
        if (payload.usage != null) await sessionUsage(this.sink, object(payload.usage))
        break
      case 'message.start':
      case 'message.delta':
      case 'message.interim':
      case 'message.complete':
      case 'reasoning.delta':
      case 'tool.start':
      case 'tool.complete':
        await this.applyTurnEvent(event)
        break
      case 'error':
        // A bare error does not identify an execution's terminal state.
        if (!reconciling) throw new HarnessSdkError('HERMES_REPLAY_GAP', 'Hermes execution requires reconciliation', false, true)
        break
    }
    this.cursor = position
  }
  /** Ignore unrelated or already applied events, but send explicit replay gaps back through recovery. */
  private eventPosition(event: NativeEvent): typeof this.cursor | undefined {
    if (event.session_id !== this.nativeId) return undefined
    if (event.type === 'session.replay_gap') throw new HarnessSdkError('HERMES_REPLAY_GAP', 'Hermes event replay is required', false, true)
    const epoch = identity(event.replay_epoch), sequence = integer(event.seq)
    if (epoch === this.cursor.epoch && sequence <= this.cursor.sequence) return undefined
    return { epoch, sequence }
  }
  /**
   * Associate native execution evidence before projecting progress. A terminal event waits only for
   * responders already delivering answers, so their ACK/settlement can precede turn completion.
   */
  private async applyTurnEvent(event: NativeEvent): Promise<void> {
    const payload = event.payload
    const admissionId = identity(event.admission_id ?? payload.admission_id)
    if (this.retired.has(admissionId)) return
    const generation = event.execution_generation
    if (generation === undefined) {
      // A cancelled FIFO row has a terminal frame but never had a native execution.
      if (event.type !== 'message.complete' || payload.outcome !== 'cancelled') throw protocolError()
      for (const [id, input] of this.submissions) if (input.admission?.id === admissionId) {
        await this.associate({ ...input.admission, status: 'terminal', outcome: 'cancelled' }, id)
      }
      return
    }
    const turn = this.turn(admissionId, integer(event.authority_epoch), generation)
    this.lastObservedTurn = turn.id
    const submissionId = payload.persisted_turn == null ? undefined : object(payload.persisted_turn).submission_id
    if (typeof submissionId === 'string') {
      const input = this.submissions.get(submissionId)
      if (input) await this.associate({ id: admissionId, sequence: input.admission?.sequence ?? 0, status: 'started', outcome: null, epoch: turn.epoch, generation }, submissionId)
    }
    if (event.type === 'message.complete') await this.interactions.waitResponders()
    await turn.apply(event)
    if (turn.terminal) for (const input of this.submissions.values()) if (input.admission?.id === admissionId) this.releaseSettledInput(input, true)
  }
  private get reconnectAttempts(): number { return this.options.reconnectAttempts ?? 3 }
  /** Await any current recovery, or start one for a disconnected channel, before dispatching another request. */
  private async ready(): Promise<void> {
    if (this.disposed) throw new HarnessSdkError('SESSION_CLOSED')
    if (this.recovery) await this.recovery
    else if (!this.channel().connected) await this.recover()
    if (this.disposed) throw new HarnessSdkError('SESSION_CLOSED')
  }
  /** Share one recovery across RPC failure callbacks and request paths; keep live traffic held until reconciliation succeeds. */
  private recover(): Promise<void> {
    if (this.recovery) return this.recovery
    this.holding = true
    const old = this.channel(); old.dispose()
    const task = this.retryRecovery(old)
    this.recovery = task
    void task.finally(() => { if (this.recovery === task) this.recovery = undefined }).catch(() => {})
    return task
  }
  /** Wait for the old reader and run the retry budget. Dispose failed channels and propagate the first non-retryable failure or the final retryable one. */
  private async retryRecovery(old: HermesRpc): Promise<void> {
    await old.finished
    let last: unknown = new HarnessSdkError('CONNECTION_CLOSED', 'Hermes connection lost', false, true)
    const attempts = this.reconnectAttempts
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (this.disposed) throw new HarnessSdkError('SESSION_CLOSED')
      if (attempt) await delay((this.options.reconnectDelayMs ?? 100) * 2 ** (attempt - 1), undefined, { signal: this.abort.signal })
      try {
        await this.recoverObservation(this.recoveryMode(attempt))
        return
      } catch (cause) {
        this.rpc?.dispose(); last = cause
        if (!recoverable(cause)) throw cause
      }
    }
    throw last
  }
  /** Open a replacement channel and reconcile execution evidence before restoring live delivery. */
  private async recoverObservation(mode: AttachMode): Promise<void> {
    this.held = []
    this.heldBytes = 0
    await this.connect(mode)
    const rpc = this.channel()
    const continuity = await this.replaySnapshot(rpc)
    await this.reconcileAdmissions(rpc)
    await this.flush(continuity, true)
    await this.readGoal(rpc, true)
    await this.flush(continuity, true)
    this.holding = false
  }
  /** Try attachment first; subsequent attempts may request owner recovery within the rolling per-session budget. */
  private recoveryMode(attempt: number): AttachMode {
    if (!attempt || this.options.startup === 'attach') return 'attach'
    while (this.ownerRecoveries.length && this.ownerRecoveries[0]! < Date.now() - 60_000) this.ownerRecoveries.shift()
    if (this.ownerRecoveries.length >= (this.options.maxOwnerRecoveriesPerMinute ?? 2)) throw new HarnessSdkError('HARNESS_UNAVAILABLE', 'Hermes owner recovery limit reached')
    this.ownerRecoveries.push(Date.now())
    return 'recover'
  }
  /** Replay available events, reconcile the resume snapshot and watermark, then select continuity for the final held batch. */
  private async replaySnapshot(rpc: HermesRpc): Promise<ReplayContinuity> {
    const replay = object(await rpc.request('session.events.since', { session_id: this.nativeId, replay_epoch: this.cursor.epoch, last_sequence: this.cursor.sequence }))
    if (typeof replay.snapshot_required !== 'boolean') throw protocolError()
    if (!replay.snapshot_required) for (const value of array(replay.events)) await this.apply(nativeEvent(value), 'contiguous', true)
    const snapshot = object(await rpc.request('session.resume', { session_id: this.nativeId, omit_messages: true }))
    const gap = replay.snapshot_required || snapshot.replay_epoch !== this.cursor.epoch
    if (gap) {
      await this.reportProgressGap()
      this.cursor = { epoch: identity(snapshot.replay_epoch), sequence: 0 }
    }
    await this.snapshot(snapshot)
    const continuity = gap ? 'snapshot' : 'contiguous'
    await this.flush(continuity, true)
    const watermark = integer(snapshot.last_sequence)
    if (this.cursor.sequence < watermark) {
      await this.reportProgressGap()
      this.cursor = { epoch: identity(snapshot.replay_epoch), sequence: watermark }
    }
    return continuity
  }
  /** Query known admissions during recovery. Reject if terminal evidence still leaves an associated turn unfinished. */
  private async reconcileAdmissions(rpc: HermesRpc): Promise<void> {
    const admissions = new Set([...this.submissions.values()].filter(value => !value.rejected).map(value => value.admission?.id).filter((id): id is string => !!id))
    for (const turn of this.turns.values()) if (!turn.terminal) admissions.add(turn.admissionId)
    for (const id of admissions) {
      if (this.turns.get(id)?.terminal) continue
      const current = await this.resultReceipt(rpc, id)
      const turn = await this.associate(current)
      if (current.status === 'terminal' && turn && !turn.terminal) throw new HarnessSdkError('HERMES_RESULT_UNAVAILABLE', 'Hermes terminal result was unavailable', false, true)
    }
  }
  /** Fetch and validate result-bearing receipt evidence for both submit completion and recovery reconciliation. */
  private async resultReceipt(rpc: HermesRpc, admissionId: string): Promise<Receipt> {
    return this.parseReceipt(await rpc.request('prompt.receipt', { session_id: this.nativeId, admission_id: admissionId, include_result: true }))
  }
  /** Mark every retained live turn's intermediate progress incomplete; each turn emits at most one notice. */
  private async reportProgressGap(): Promise<void> {
    for (const turn of this.turns.values()) await turn.gap()
  }
  /**
   * Dispatch a text-only native input once. Resolve a queued or started admission after reconciling
   * available evidence, or reject while retaining correlation for uncertain acceptance.
   */
  private async submit(params: AhpRequestMap['input/submit']): Promise<AhpResultMap['input/submit']> {
    if (params.delivery !== 'native' || params.outputSchema !== undefined || params.input.some(value => value.type !== 'text') || Object.keys(params.overrides ?? {}).length) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
    await this.ready()
    const input = this.retainInput(params)
    try {
      let native = await this.submitReceipt(params.submissionId, input)
      let turn = await this.associate(native, params.submissionId)
      if (native.status === 'terminal' && turn && !turn.terminal) {
        native = await this.resultReceipt(this.channel(), native.id)
        turn = await this.associate(native, params.submissionId)
        if (!turn?.terminal) throw new HarnessSdkError('HERMES_RESULT_UNAVAILABLE', 'Hermes terminal result was unavailable', false, true)
      }
      if (input.rejected) throw new HarnessSdkError('INPUT_CANCELLED')
      return turn ? { submissionId: params.submissionId, accepted: true, disposition: 'started', turnId: turn.id, receipt: publicReceipt(native) }
        : { submissionId: params.submissionId, accepted: true, disposition: 'queued', receipt: publicReceipt(native) }
    } catch (cause) {
      if (cause instanceof HarnessSdkError && !cause.outcomeUnknown) input.rejected = true
      throw cause
    } finally {
      input.acknowledged = true
      this.releaseSettledInput(input, input.admission ? this.turns.get(input.admission.id)?.terminal : false)
    }
  }
  /** Enforce identity/count/byte budgets before native dispatch, evicting only acknowledged inputs with known outcomes. */
  private retainInput(params: Pick<AhpRequestMap['input/submit'], 'submissionId' | 'input'>, goalKickoff = false): Submission {
    if (this.submissions.has(params.submissionId)) throw new HarnessSdkError('SUBMISSION_ID_CONFLICT')
    if (this.submissions.size >= (this.options.maxSubmissions ?? 1024)) {
      const old = [...this.submissions].find(([, value]) => value.acknowledged && (value.rejected || value.admission && (this.turns.get(value.admission.id)?.terminal || this.retired.has(value.admission.id))))
      if (!old) throw new HarnessSdkError('BACKPRESSURE_EXCEEDED')
      this.releaseInput(old[1])
      this.submissions.delete(old[0])
    }
    const input: Submission = { input: params.input.map(value => value.type === 'text' ? value.text : '').join('\n'), acknowledged: false, rejected: false, goalKickoff }
    const bytes = Buffer.byteLength(input.input)
    if (this.submissionBytes + bytes > (this.options.maxBufferedBytes ?? 16 * 1024 * 1024)) throw new HarnessSdkError('BACKPRESSURE_EXCEEDED')
    this.submissionBytes += bytes
    this.submissions.set(params.submissionId, input)
    return input
  }
  /** Recover admission evidence after an ambiguous submit failure, without retrying the mutation. */
  private async submitReceipt(submissionId: string, input: Submission): Promise<Receipt> {
    try {
      return this.parseReceipt(await this.channel().request('prompt.submit', { session_id: this.nativeId, text: input.input, submission_id: submissionId }, true))
    } catch (cause) {
      if (!recoverable(cause) || !cause.outcomeUnknown || this.reconnectAttempts === 0) throw cause
      try { await this.recover() } catch (recovery) {
        const code = recovery instanceof HarnessSdkError ? recovery.code : 'CONNECTION_CLOSED'
        throw new HarnessSdkError(code, 'Hermes submission outcome is unknown after reconnect', false, true)
      }
      if (!input.admission) throw new HarnessSdkError('RESULT_UNKNOWN', 'Hermes submission outcome is unknown; do not resend', false, true)
      return input.admission
    }
  }
  private releaseSettledInput(input: Submission, terminal = false): void {
    if (input.acknowledged && (input.rejected || terminal)) this.releaseInput(input)
  }
  /** Release retained text idempotently without discarding the admission's replay/correlation guard. */
  private releaseInput(input: Submission): void { this.submissionBytes -= Buffer.byteLength(input.input); input.input = '' }

  private readonly params: SessionOpenParams
  private readonly sink: SessionEventSink
  private readonly options: HermesAdapterOptions
  private readonly profileId: string
  private goals: boolean
  private goal?: GoalState
  private goalRevision = 0
  private lastObservedTurn?: string
  private readonly released: () => void
}

interface Submission {
  input: string
  admission?: Receipt
  /** The submit call has settled, so terminal evidence may release its retained text. */
  acknowledged: boolean
  rejected: boolean
  goalKickoff?: boolean
}
/** Snapshot reconciliation may bridge missing sequences, but still records incomplete turn progress. */
type ReplayContinuity = 'contiguous' | 'snapshot'

/** Retry only transport/replay failures; correlation, validation and terminal-evidence failures remain final. */
const recoverable = (cause: unknown): cause is HarnessSdkError => cause instanceof HarnessSdkError && ['CONNECTION_CLOSED', 'RPC_TIMEOUT', 'HARNESS_UNAVAILABLE', 'HERMES_REPLAY_GAP'].includes(cause.code)
