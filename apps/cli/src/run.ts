// Assembles the harness adapter, runs one turn and emits the output contract; it must not parse CLI input.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createClient, type Client, type HarnessAdapter } from '@anureo/sdk'
import type { SwarmAdapterOptions, SwarmComposeOptions, SwarmModel } from '@anureo/adapter-swarm'
import type { AhpEvent } from '@anureo/protocol'
import { printEvent, printResult } from './project'
import { codexModels, claudeModels, piModels, loadSwarmModelCatalog } from './models'

/** Native harnesses available directly or as the backend for a swarm. */
export const BACKEND_HARNESSES = ['codex', 'claude', 'hermes', 'pi', 'acp', 'grok'] as const
type BackendHarness = (typeof BACKEND_HARNESSES)[number]
export type HarnessSelection = { name: BackendHarness } | { name: 'swarm'; backend: BackendHarness }
/** Sandbox axis values; only harnesses with a defined mapping accept the flag. */
export const SANDBOX_VALUES = ['read-only', 'workspace', 'full'] as const
export type Sandbox = (typeof SANDBOX_VALUES)[number]
export type OutputMode = 'stream' | 'result'

/** Dispatch timeout for session open/submit and non-Swarm result waits; Swarm execution waits without a deadline. */
const DISPATCH_TIMEOUT_MS = 180_000

/** --sandbox → native permissionMode per harness; harnesses without an entry reject the flag in cli.ts. */
const PERMISSION_MODE: Partial<Record<BackendHarness, Record<Sandbox, string>>> = {
  codex: { 'read-only': 'read-only', workspace: 'agent', full: 'agent-full-access' },
  claude: { 'read-only': 'plan', workspace: 'acceptEdits', full: 'bypassPermissions' },
}

export const supportsSandbox = (backend: BackendHarness): boolean => PERMISSION_MODE[backend] !== undefined

export interface WorkflowExecution {
  prompt: string
  loadWorkflow: NonNullable<SwarmComposeOptions['loadWorkflow']>
  signal: AbortSignal
}

export type RunOptions = {
  harness: HarnessSelection
  command?: string
  harnessArgs?: string[]
  cwd: string
  homeDirectory?: string
  model?: string
  resume?: string
  sandbox?: Sandbox
  outputSchema?: unknown
  output: OutputMode
  reviewProfile?: boolean
  reviewFeedback?: string
  verbose: boolean
} & ({ prompt: string; workflow?: never } | { workflow: WorkflowExecution; prompt?: never })

export interface RunIo { out: (text: string) => void; err: (text: string) => void }

/** Dynamically imported so a missing harness dependency only fails when that harness is selected. */
async function createAdapter(harness: BackendHarness, options: RunOptions, io: RunIo): Promise<{ adapter: HarnessAdapter; models?: () => Promise<SwarmModel[]>; effortConfigKey?: 'effort' | 'thinkingLevel' }> {
  const { command } = options
  try {
    switch (harness) {
      case 'codex': {
        const { createCodexAdapter } = await import('@anureo/adapter-codex')
        const adapter = createCodexAdapter({ command: command ?? 'codex', ...(options.harnessArgs?.length ? { args: options.harnessArgs } : {}) })
        return { adapter, effortConfigKey: 'effort', models: async () => codexModels(await adapter.listModels(options.cwd)) }
      }
      case 'claude': {
        const { createClaudeAdapter } = await import('@anureo/adapter-claude')
        // defaultHome uses the Claude CLI's own login; the CLI is a local developer tool.
        const launch = { defaultHome: true, ...(command && { command }), ...(options.harnessArgs?.length && { args: options.harnessArgs }) }
        return { adapter: createClaudeAdapter(launch), effortConfigKey: 'effort', models: async () => {
          const { createClaudeCatalogSession } = await import('@anureo/adapter-claude/catalog')
          const catalog = createClaudeCatalogSession({ ...launch, cwd: options.cwd })
          try { return claudeModels(await catalog.listModels()) } finally { await catalog.dispose() }
        } }
      }
      case 'hermes': {
        const { createHermesAdapter } = await import('@anureo/adapter-hermes')
        return { adapter: createHermesAdapter({ ...(command && { command }), ...(options.harnessArgs?.length && { args: options.harnessArgs }) }) }
      }
      case 'pi': {
        const { createPiAdapter } = await import('@anureo/adapter-pi')
        return { adapter: createPiAdapter({}), effortConfigKey: 'thinkingLevel', models: async () => {
          const { createPiCatalogSession } = await import('@anureo/adapter-pi/catalog')
          return piModels((await createPiCatalogSession({ cwd: options.cwd })).models)
        } }
      }
      case 'grok': {
        // Grok Build over ACP: --args extends the agent flags before the stdio mode, and credentials come from `grok login` or XAI_API_KEY.
        const { createGrokBuildAcpAdapter } = await import('@anureo/adapter-acp')
        return { adapter: createGrokBuildAcpAdapter({ ...(command && { command }), ...(options.harnessArgs?.length && { agentArgs: options.harnessArgs }) }) }
      }
      case 'acp': {
        const { createAcpAdapter } = await import('@anureo/adapter-acp')
        return { adapter: createAcpAdapter({ command: command as string, ...(options.harnessArgs?.length && { args: options.harnessArgs }) }) }
      }
    }
  } catch (cause) {
    if (options.verbose) io.err(`anureo: failed to load ${harness} adapter: ${(cause as Error).message}\n`)
    throw cause
  }
}

/** Run one turn and print the stream/result contract. A workflow interrupted by the user exits 130. */
export async function runTurn(options: RunOptions, io: RunIo): Promise<number> {
  let client: Client | undefined
  let backend: Client | undefined
  let interrupt: (() => void) | undefined
  const workflowSignal = options.workflow?.signal
  // Aborts the event drain on result/submit failure; events are observation only.
  const drainAbort = new AbortController()
  try {
    workflowSignal?.throwIfAborted()
    const { harness, workflow } = options
    const backendName = harness.name === 'swarm' ? harness.backend : harness.name
    const native = await createAdapter(backendName, options, io)
    const nativeAdapter = native.adapter
    const identity = {
      adapterId: harness.name,
      runtimeConfigId: harness.name === 'swarm' ? `cli:${backendName}` : 'cli',
    }
    let adapter: HarnessAdapter
    let sessionInstructions: string | undefined
    if (harness.name === 'swarm') {
      const { createSwarmAdapter } = await import('@anureo/adapter-swarm')
      const { findProjectRoot, loadBeeProfiles, profileStorageInstructions, moduleRoutingInstructions } = await import('./profiles')
      const { applyModelGuidance } = await import('./model-guidance')
      const project = await findProjectRoot(options.cwd)
      sessionInstructions = [profileStorageInstructions(project, options.homeDirectory), moduleRoutingInstructions()].join('\n\n')
      const profiles = await loadBeeProfiles(options.cwd, options.homeDirectory)
      if (options.verbose) {
        for (const { profile, source, sourceFile } of profiles) io.err(`anureo: bee @${source.scope}/${profile.id} from ${sourceFile}\n`)
      }
      backend = await createClient({
        adapter: nativeAdapter,
        identity: { adapterId: backendName, runtimeConfigId: 'cli-swarm' },
      })
      let profileReview: SwarmAdapterOptions['profileReview']
      if (options.reviewProfile) {
        const { saveProfileProposal } = await import('./profile-review')
        profileReview = {
          feedback: options.reviewFeedback,
          async onResult(review) {
            const label = `anureo: profile review @${review.profileSource ? review.profileSource.scope + '/' : ''}${review.profileId}`
            const usage = review.usage?.cacheRead === undefined ? '' : ` (cacheRead=${review.usage.cacheRead})`
            if (review.status === 'proposed') {
              try {
                const file = await saveProfileProposal(project, review, review.sourceFile)
                io.err(`${label}: saved ${file}${usage}\n`)
              } catch (cause) {
                io.err(`${label}: cannot save proposal: ${(cause as Error).message}\n`)
              }
            } else {
              const detail = review.status === 'skipped' ? review.reason : review.code
              io.err(`${label}: ${review.status}: ${detail}${usage}\n`)
            }
          },
        }
      }
      const discoveredModels = await loadSwarmModelCatalog(native.models, message => { if (options.verbose) io.err(`anureo: ${message}\n`) }, native.effortConfigKey)
      const modelCatalog = await applyModelGuidance(discoveredModels, backendName, project, options.homeDirectory)
      const { loadSwarmCompose, composeJournalDirectory, legacyComposeJournalDirectory } = await import('./workflows')
      const composeRegistrations = workflow ? [] : await loadSwarmCompose(options.cwd, options.homeDirectory)
      if (options.verbose) {
        for (const registration of composeRegistrations) io.err(`anureo: Compose registration ${registration.id} (${registration.scope}) from ${registration.sourceFile}\n`)
      }
      adapter = createSwarmAdapter({
        backend, profileEntries: profiles, profileReview, modelCatalog,
        beePromotion: { directory: join(options.homeDirectory ?? homedir(), '.anureo', 'fixed-bee-sessions') },
        compose: workflow ? { registrations: [], loadWorkflow: workflow.loadWorkflow } : {
          registrations: composeRegistrations.map(({ scope: _scope, sourceFile: _sourceFile, ...registration }) => registration),
          journalDirectory: composeJournalDirectory(project),
          legacyJournalDirectory: legacyComposeJournalDirectory(project),
        },
      })
    } else {
      adapter = nativeAdapter
    }
    client = await createClient({ adapter, identity })
    workflowSignal?.throwIfAborted()
    const permissionMode = options.sandbox && PERMISSION_MODE[backendName]?.[options.sandbox]
    const session = options.resume
      ? await client.sessions.resume({
          binding: { ...identity, sessionId: options.resume },
          cwd: options.cwd,
        }, { timeoutMs: DISPATCH_TIMEOUT_MS })
      : await client.sessions.create({
          cwd: options.cwd,
          ...(sessionInstructions && { instructions: sessionInstructions }),
          ...(options.model && { model: options.model }),
          ...(permissionMode && { permissionMode }),
        }, { timeoutMs: DISPATCH_TIMEOUT_MS, signal: workflowSignal })
    if (options.verbose) {
      const label = harness.name === 'swarm' ? `swarm:${backendName}` : backendName
      io.err(`anureo: session ${session.binding.sessionId} on ${label}\n`)
    }

    // Drain ordered session events in the background; abort releases a pending read.
    const draining = (async () => {
      try {
        for await (const event of session.events({ signal: drainAbort.signal })) {
          if (options.output === 'stream') printEvent(event as AhpEvent, io.out)
          if ((event as AhpEvent).type === 'turn/completed') break
        }
      } catch { /* aborted or session closed after failure */ }
    })()

    workflowSignal?.throwIfAborted()
    const turn = await session.submit({
      input: workflow ? workflow.prompt : options.prompt,
      ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema as never } : {}),
    }, { timeoutMs: DISPATCH_TIMEOUT_MS })
    const resultPromise = turn.result({ timeoutMs: harness.name === 'swarm' ? null : DISPATCH_TIMEOUT_MS })
    const result = workflowSignal ? await Promise.race([
      resultPromise,
      new Promise<never>((_, reject) => {
        interrupt = () => { void turn.interrupt({ timeoutMs: DISPATCH_TIMEOUT_MS }).catch(reject) }
        workflowSignal.addEventListener('abort', interrupt, { once: true })
        if (workflowSignal.aborted) interrupt()
      }),
    ]) : await resultPromise
    await draining

    if (options.output === 'result') printResult(result, session.binding, io.out)
    else if (result.status !== 'completed' && result.error && options.verbose) {
      io.err(`anureo: turn ${result.status}: ${result.error.code} ${result.error.message}\n`)
    }
    if (workflowSignal && (workflowSignal.aborted || result.status === 'interrupted')) return 130
    return result.status === 'failed' ? 2 : 0
  } catch (cause) {
    // Startup/submit failures are not session events: report on stderr, keep stdout empty or event-pure.
    drainAbort.abort()
    if (workflowSignal?.aborted) return 130
    io.err(`anureo: ${(cause as Error).message ?? String(cause)}\n`)
    return 2
  } finally {
    if (interrupt) workflowSignal?.removeEventListener('abort', interrupt)
    await client?.dispose().catch(() => {})
    await backend?.dispose().catch(() => {})
  }
}
