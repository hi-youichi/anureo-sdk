import { HarnessSdkError, sdkError, type Client, type HarnessAdapter } from '@anureo/sdk'
import { AHP_PROTOCOL_CONTRACT, AHP_PROTOCOL_VERSION, assertRequest, negotiateVersion, type Capabilities } from '@anureo/protocol'
import { releaseSession } from './execution'
import { BeeProfileRegistry, type BeeProfile, type BeeProfileRegistration } from './profiles'
import { ProfileReviews, type BeeProfileReview } from './profile-review'
import { SwarmSession } from './session'
import { BeeManager, type SwarmLimits } from './bee-manager'
import { ManagementBridgeManager } from './management-bridge'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { mainInstructions } from './instructions'
import { modelInstructions, parseModelCatalog, type SwarmModelCatalog, type MemberBackend } from './models'
import { ResultStore, type SwarmResultOptions } from './results'
import { CompletionMailbox, type SwarmMailboxOptions } from './coordination/mailbox'
import type { EvolutionController } from './evolution/types'
import { HookRunner, type SwarmHookOptions, type HookContext } from './hooks'
import { parseSwarmComposeOptions, type SwarmComposeOptions } from './compose/types'
import { ComposeRunner } from './compose/runner'
import { BeePromotion, type SwarmBeePromotionOptions } from './bee-promotion'
import { MANAGEMENT_TOOLS } from './management-tools'
import { MEMBER_SERVER_NAME, MEMBER_COMPOSE_TOOLS, mainComposeTools } from './compose/tools'
export type { SwarmHooks, SwarmHookOptions, HookContext, HookDiagnostic, SwarmAssignment, AssignmentRevisionPin, DelegationSnapshot, TaskSnapshot, AssessmentSnapshot, TurnSnapshot, BeforeDelegateResult, Immutable } from './hooks'

export { parseBeeProfile, type BeeProfile, type BeeProfileScope, type BeeProfileSource, type BeeProfileRegistration, type BeeProfileReference } from './profiles'
export type { SwarmBeePromotionOptions } from './bee-promotion'
export type { BeeProfileReview } from './profile-review'
export { parseModelGuidance, parseModelCatalog, type ModelGuidance, type SwarmModel, type SwarmBackendModelCatalog, type SwarmModelCatalog, type BeeExecutionSelection } from './models'
export type { SwarmResultOptions, ResultDescriptor } from './results'
export type { SwarmMailboxOptions, CompletionNotice } from './coordination/mailbox'
export type { SwarmComposeRegistration, SwarmComposeOptions, SwarmComposeLimits, SwarmComposeRunContext } from './compose/types'
export type { SwarmDslWorkflow, SwarmWorkflowAuthoring, SwarmWorkflowGraph, ComposeProfileRef } from './compose/types'
export { parseSwarmComposeOptions, parseSwarmComposeRegistration } from './compose/types'
export type {
  SwarmComposeRegistration as SwarmWorkflowRegistration, SwarmComposeOptions as SwarmWorkflowOptions,
  SwarmComposeLimits as SwarmWorkflowLimits, SwarmComposeRunContext as SwarmWorkflowRunContext,
} from './compose/types'
export { parseSwarmComposeOptions as parseSwarmWorkflowOptions, parseSwarmComposeRegistration as parseSwarmWorkflowRegistration } from './compose/types'

export interface SwarmAdapterOptions extends SwarmHookOptions {
  /** Initialized SDK Client. The caller owns it and releases it after the swarm client. */
  backend: Client
  /** Hard limits for session members and turn assignments. */
  limits?: Partial<SwarmLimits>
  /** Optional SDK Clients keyed by fixed profile ID or temporary member role. */
  memberBackends?: Readonly<Record<string, Client>>
  /** Application-owned discovery snapshot, grouped by the existing memberBackends routes. */
  modelCatalog?: SwarmModelCatalog
  /** Session-local full-text retention. Omitted results remain explicitly described. */
  results?: SwarmResultOptions
  /** Session completion notification capacity, reserved before accepting work. */
  mailbox?: SwarmMailboxOptions
  /** Fixed bees available to the main assistant and to explicit @id assignments. */
  profiles?: readonly BeeProfile[]
  /** Origin-aware registrations. Mutually exclusive with profiles; no filesystem scanning is performed. */
  profileEntries?: readonly BeeProfileRegistration[]
  /** Optional persistent resolver/evidence controller. seed() checks the configured source baseline.
   * Caller ownership is the default: close it after the Swarm client to drain/cancel background work.
   * Adapter ownership closes it at disposal start, suppressing pending publication, then drains cleanup.
   * Evidence hooks are composed with application hooks; do not manually register them again.
   * Legacy profileReview remains explicit and independent; evolution never starts legacy reviews.
   */
  evolution?: { controller: EvolutionController; ownership?: 'caller' | 'adapter' }
  /** Enable detached fixed-bee reviews. Client disposal awaits pending reviews and callbacks. */
  profileReview?: {
    onResult: (review: BeeProfileReview, context: HookContext) => void | Promise<void>
    feedback?: string
  }
  /** Persist and resume fixed Bees created when temporary Bees finish. */
  beePromotion?: SwarmBeePromotionOptions
  /** Register Compose tasks executable by the host, the main agent and members. */
  compose?: SwarmComposeOptions
  /** @deprecated Use compose. */
  workflows?: SwarmComposeOptions
}

const capabilities: Capabilities = {
  input: { delivery: ['native'], interrupt: { targets: ['turn'], reportsPendingInputs: false } },
  turn: { inputModalities: ['text'] },
  subagents: { events: 'nested' },
}

export function createSwarmAdapter(options: SwarmAdapterOptions): HarnessAdapter {
  const { backend } = options
  if (options.beePromotion && (typeof options.beePromotion.directory !== 'string' || !options.beePromotion.directory.trim())) {
    throw new HarnessSdkError('SWARM_INVALID_BEE_PROMOTION', 'A private storage directory is required')
  }
  const promotionOptions = options.beePromotion && { ...options.beePromotion }
  const limits: SwarmLimits = { maxBees: 8, maxConcurrentTasks: 3, maxTasksPerTurn: 16, settleTimeoutMs: 30_000, ...options.limits }
  for (const value of Object.values(limits)) if (!Number.isSafeInteger(value) || value < 1) throw new HarnessSdkError('SWARM_INVALID_LIMITS')
  // Validate before opening the bridge or borrowing native sessions; detach caller-owned options.
  const runtime = { results: options.results && { ...options.results }, mailbox: options.mailbox && { ...options.mailbox } }
  new ResultStore(runtime.results).close()
  new CompletionMailbox(runtime.mailbox).close()
  const bridges = new ManagementBridgeManager()
  const sessions = new Set<SwarmSession>()
  const memberBackends = new Map(Object.entries(options.memberBackends ?? {}))
  const modelCatalog = parseModelCatalog(options.modelCatalog, [...memberBackends.keys()])
  const defaultBackend: MemberBackend = { client: backend, route: { kind: 'default' }, catalog: modelCatalog.default }
  const backendFor = (role: string): MemberBackend => memberBackends.has(role)
    ? { client: memberBackends.get(role)!, route: { kind: 'member', key: role }, catalog: modelCatalog.members?.[role] }
    : defaultBackend
  const availableModels = modelInstructions(defaultBackend, [...memberBackends.keys()].map(key => ({ key, backend: backendFor(key) })))
  const reviewHooks = new HookRunner(options)
  const reviews = options.profileReview && new ProfileReviews(options.profileReview.onResult, options.profileReview.feedback, reviewHooks)
  if (options.compose !== undefined && options.workflows !== undefined) throw new HarnessSdkError('SWARM_INVALID_COMPOSE', 'Use either compose or the deprecated workflows option')
  const compose = parseSwarmComposeOptions(options.compose ?? options.workflows)
  if (options.profiles !== undefined && options.profileEntries !== undefined) throw new HarnessSdkError('SWARM_INVALID_PROFILE', 'Use either profiles or profileEntries')
  const profiles = new BeeProfileRegistry(options.profileEntries ?? (options.profiles ?? []).map(profile => ({ profile })))
  const rootCatalog = options.profileEntries === undefined ? undefined : profiles.catalog([])
  let disposed = false
  return {
    async initialize(params) {
      if (disposed) throw new HarnessSdkError('RUNTIME_DISPOSED')
      assertRequest('initialize', params)
      negotiateVersion(params.protocolVersions)
      return {
        protocolVersion: AHP_PROTOCOL_VERSION,
        protocolContract: AHP_PROTOCOL_CONTRACT,
        runtime: { name: 'swarm', version: '0.2.0', adapter: 'swarm' },
        capabilities,
      }
    },
    async openSession(params, sink) {
      if (disposed) throw new HarnessSdkError('RUNTIME_DISPOSED')
      if (params.mode !== 'new') throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
      const { cwd, model, instructions, permissionMode, config, mcpServers } = params
      if (mcpServers?.some(server => server.name === 'anureo-swarm')) throw new HarnessSdkError('SWARM_RESERVED_MCP_NAME')
      const promotion = promotionOptions && new BeePromotion(promotionOptions, cwd, params, backend.identity)
      const generated = promotion ? (await promotion.list(undefined, 16)).records.flatMap(record => promotion.registration(record) ?? []) : []
      const displayedProfiles = generated.length ? new BeeProfileRegistry([
        ...profiles.entries, ...generated.filter(entry => !profiles.resolve(entry.profile.id, 'project')),
      ]) : profiles
      const tools = MANAGEMENT_TOOLS.filter(tool => {
        if (tool.name === 'bee_catalog') return rootCatalog !== undefined
        return promotion !== undefined || !['bee_finish', 'bee_profiles'].includes(tool.name)
      })
      const members = new BeeManager(params, sink, backendFor, profiles, limits, reviews, new HookRunner(options, options.evolution?.controller.hooks), options.evolution?.controller, runtime, promotion)
      const wrapTool = async (promise: Promise<unknown>): Promise<CallToolResult> => {
        try {
          const response = { content: [{ type: 'text' as const, text: JSON.stringify(await promise) }] }
          if (Buffer.byteLength(JSON.stringify(response)) > 128 * 1024) throw new HarnessSdkError('SWARM_RESPONSE_TOO_LARGE')
          return response
        }
        catch (cause) { return { isError: true, content: [{ type: 'text' as const, text: `${sdkError(cause).code}: ${cause instanceof Error ? cause.message : 'SWARM_TOOL_FAILED'}` }] } }
      }
      const defaultStepRole = memberBackends.has('workflow') && !memberBackends.has('compose') ? 'workflow' : 'compose'
      const runner = compose ? new ComposeRunner({ members, params, sink, options: compose, resolveBackend: backendFor, defaultStepRole, settleTimeoutMs: limits.settleTimeoutMs }) : undefined
      if (runner) members.compose = {
        attachMemberServer: async beeId => bridges.create(
          (name, args, signal) => wrapTool(runner.memberCall(beeId, name, args, signal)),
          { name: MEMBER_SERVER_NAME, tools: MEMBER_COMPOSE_TOOLS, aliases: ['workflow_list', 'workflow_run', 'workflow_status', 'workflow_send'] }),
      }
      const bridge = await bridges.create((name, args, signal) => wrapTool(
        runner && /^(compose|workflow)_/.test(name) ? runner.callMain(name, args, signal) : members.call(name, args, signal)),
        { tools: compose ? [...tools, ...mainComposeTools(!!compose.loadFile, !!compose.workflowAuthoring)] : tools,
          ...(compose ? { aliases: ['workflow_list', 'workflow_run', 'workflow_status'] } : {}) })
      try {
        const main = await backend.sessions.create({ cwd, model, instructions: mainInstructions(displayedProfiles, [...memberBackends.keys()], instructions, availableModels, compose?.registrations, !!compose?.loadFile, !!compose?.workflowAuthoring, !!promotion, rootCatalog), permissionMode, config, mcpServers: [...(mcpServers ?? []), bridge.config] })
        if (disposed) { await releaseSession(main); throw new HarnessSdkError('RUNTIME_DISPOSED') }
        const session = new SwarmSession(params, sink, capabilities, main, members, bridge, () => { sessions.delete(session) }, runner)
        sessions.add(session)
        return session
      } catch (cause) {
        await bridge.dispose()
        await runner?.close()
        await members.close()
        throw cause
      }
    },
    async dispose() {
      disposed = true
      const evolutionClosing = options.evolution?.ownership === 'adapter' ? options.evolution.controller.close() : undefined
      const results = await Promise.allSettled([...sessions].map(session => session.dispose()))
      if (evolutionClosing) results.push(...await Promise.allSettled([evolutionClosing]))
      await reviews?.drain()
      await bridges.dispose()
      if (results.some(result => result.status === 'rejected')) throw new HarnessSdkError('RESOURCE_RELEASE_FAILED')
    },
  }
}
