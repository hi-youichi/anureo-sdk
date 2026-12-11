// beer(): an agent()-shaped Compose step that runs as a swarm bee under a façade client.
import { HarnessSdkError, type Client, type TurnResult } from '@anureo/sdk'
import type { z } from 'zod'
import { agent, isDroppedOutcome, journaledCall, prepareOutputSchema } from '@anureo/compose'
import type { JsonValue } from '@anureo/protocol'
import { swarmComposeClient, type SwarmComposeDelegate, type ComposeStep } from './runner'
import type { ComposeBeeOptions, SwarmComposeRunContext } from './types'

/** agent() options plus bee-specific fields; bee-only fields require a swarm Compose client. */
export interface BeerOptions<S extends z.ZodObject = z.ZodObject> {
  client: Client
  cwd: string
  model?: string
  instructions?: string
  /** Ignored under swarm (the session owns it); must be omitted there. */
  permissionMode?: string
  schema?: S
  /** Member backend route for the step bee; defaults to the swarm default backend. */
  role?: string
  /** Display name for the step bee. */
  name?: string
  /**
   * Run the step on a fixed Bee profile (its instructions, model and effort) instead of a temporary bee.
   * Steps with the same profile reuse one bee within the turn. Cannot be combined with role, name,
   * model or instructions.
   */
  profileId?: string
  /** Profile scope; omitted uses the default project-then-user precedence. */
  profileScope?: 'user' | 'project'
  context?: string
  constraints?: string
  expectedOutput?: string
}

export function bindComposeBee(client: Client, cwd: string): SwarmComposeRunContext['beer'] {
  function invoke(prompt: string, options?: ComposeBeeOptions<never>): Promise<string | null>
  function invoke<S extends z.ZodObject>(prompt: string, options: ComposeBeeOptions<S> & { schema: S }): Promise<z.output<S> | null>
  function invoke(prompt: string, options: ComposeBeeOptions = {}) {
    return beer(prompt, { ...options, client, cwd })
  }
  return invoke
}

const BEER_ONLY_FIELDS = ['role', 'name', 'profileId', 'profileScope', 'context', 'constraints', 'expectedOutput'] as const

export function beer(prompt: string, options: BeerOptions<never> & { schema?: undefined }): Promise<string | null>
export function beer<S extends z.ZodObject>(prompt: string, options: BeerOptions<S> & { schema: S }): Promise<z.output<S> | null>
export function beer<S extends z.ZodObject>(prompt: string, options: BeerOptions<S>): Promise<string | z.output<S> | null>
/** One Compose step: a pooled swarm bee under a façade client, or plain agent() otherwise. */
export async function beer(prompt: string, options: BeerOptions): Promise<string | Record<string, unknown> | null> {
  const delegate = (options.client as unknown as Record<typeof swarmComposeClient, SwarmComposeDelegate | undefined>)[swarmComposeClient]
  if (!delegate) {
    const beeOnly = BEER_ONLY_FIELDS.find(field => options[field] !== undefined)
    if (beeOnly !== undefined) {
      throw new HarnessSdkError('SWARM_OPTION_REQUIRES_SWARM', `"${beeOnly}" requires a swarm Compose client; pass ctx.client from the SwarmComposeRunContext`)
    }
    return agent(prompt, options)
  }
  if (options.permissionMode !== undefined) throw new HarnessSdkError('SWARM_OPTION_UNSUPPORTED', 'permissionMode is owned by the swarm session')
  if (options.profileScope !== undefined && options.profileId === undefined) throw new HarnessSdkError('SWARM_INVALID_PROFILE', 'profileScope requires profileId')
  if (options.profileId !== undefined && (options.role !== undefined || options.name !== undefined || options.model !== undefined || options.instructions !== undefined)) {
    throw new HarnessSdkError('SWARM_INVALID_PROFILE', 'profileId cannot be combined with role, name, model or instructions')
  }
  const output = options.schema === undefined ? undefined : prepareOutputSchema(options.schema)
  if (output && !delegate.outputSchemaAdvertised) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED', 'Swarm Compose did not advertise structured output')
  const canonical: JsonValue = {
    model: options.model ?? null,
    instructions: options.instructions ?? null,
    permissionMode: null,
    schema: output?.schema ?? null,
    cwd: options.cwd,
    client: options.client.identity,
    role: options.role ?? null,
    context: options.context ?? null,
    constraints: options.constraints ?? null,
    expectedOutput: options.expectedOutput ?? null,
    // Added only when set so journals of steps without a profile keep their identity.
    ...(options.profileId !== undefined ? { profileId: options.profileId, profileScope: options.profileScope ?? null } : {}),
  }
  const call = { prompt, canonical, droppedCode: 'BEER_DROPPED', failureCode: 'BEER_FAILED' }
  const step: ComposeStep = {
    prompt,
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.profileId !== undefined ? { profile: { id: options.profileId, ...(options.profileScope !== undefined ? { scope: options.profileScope } : {}) } } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.context !== undefined ? { context: options.context } : {}),
    ...(options.constraints !== undefined ? { constraints: options.constraints } : {}),
    ...(options.expectedOutput !== undefined ? { expectedOutput: options.expectedOutput } : {}),
    ...(output !== undefined ? { outputSchema: output.schema } : {}),
  }
  const execute = async (): Promise<JsonValue | null> => {
    const result = await delegate.step(step)
    if (result.status === 'completed') {
      if (output) return await output.parse(result.text) as unknown as JsonValue
      return result.text
    }
    if (result.error && isDroppedOutcome(result.error, result.status)) return null
    if (result.status === 'interrupted' && delegate.turnEnded()) throw new HarnessSdkError('SWARM_COMPOSE_TURN_ENDED', 'The outer turn ended; queued Compose steps were cancelled')
    if (result.error) {
      const { code, message, retryable, outcomeUnknown, details } = result.error
      throw new HarnessSdkError(code, message, retryable, outcomeUnknown, details)
    }
    throw new HarnessSdkError('BEER_INTERRUPTED')
  }
  if (output) return journaledCall(call, execute, stored => output.parse(JSON.stringify(stored)) as unknown as Record<string, unknown>)
  return journaledCall(call, execute) as Promise<string | null>
}
