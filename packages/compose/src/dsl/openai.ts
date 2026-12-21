import { HarnessSdkError } from '@anureo/sdk'
import type { AgentExecution } from './plan'
import type { LlmRequest, LlmResolver, StepContext } from './host'

/** Configuration for direct OpenAI Responses API calls made by DSL `llm` nodes. */
export interface OpenAiLlmOptions {
  readonly apiKey: string
  /** Defaults to the OpenAI API endpoint. A compatible gateway may supply its own `/v1` base URL. */
  readonly baseUrl?: string
  /** Default model used when the workflow does not select one with `using { model: ... }`. */
  readonly model?: string
  /** Injectable fetch implementation for gateways and deterministic host integrations. */
  readonly fetch?: typeof fetch
}

/** Configure OpenAI credentials centrally; DSL steps select a credential through `apiKeyRef`. */
export interface OpenAiLlmHostOptions {
  readonly apiKeys: Readonly<Record<string, string>>
  readonly baseUrl?: string
  readonly model?: string
  readonly fetch?: typeof fetch
  /** Optional host-side defaults for named steps; DSL `using` values take precedence. */
  readonly steps?: Readonly<Record<string, OpenAiLlmStepOptions>>
}

export interface OpenAiLlmStepOptions {
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly model?: string
  readonly fetch?: typeof fetch
}

/** Legacy host-side per-step configuration. */
export interface OpenAiLlmSteps {
  readonly steps: Readonly<Record<string, OpenAiLlmOptions>>
}

export type OpenAiLlmConfig = OpenAiLlmOptions | OpenAiLlmSteps | OpenAiLlmHostOptions

export type ResolveLlm = (context: StepContext, execution: AgentExecution) => LlmResolver

/** Create a host resolver that submits one schema-constrained request to OpenAI's Responses API. */
export function createOpenAiLlmResolver(options: OpenAiLlmOptions): ResolveLlm {
  if (typeof options.apiKey !== 'string' || !options.apiKey.trim()) {
    throw new HarnessSdkError('INVALID_PARAMS', 'OpenAI API key must be a nonempty string.')
  }
  const defaultEndpoint = normalizeEndpoint(options.baseUrl)
  const request = options.fetch ?? globalThis.fetch
  if (typeof request !== 'function') throw new HarnessSdkError('INVALID_PARAMS', 'Fetch is unavailable for OpenAI requests.')

  return (_context, execution) => ({
    complete: async ({ prompt, model, schema, signal }: LlmRequest) => {
      const selectedModel = model ?? execution.model ?? options.model
      if (!selectedModel?.trim()) throw new HarnessSdkError('DSL_LLM_MODEL_REQUIRED', 'An OpenAI model must be selected.')
      const endpoint = execution.baseUrl ? normalizeEndpoint(execution.baseUrl) : defaultEndpoint
      signal.throwIfAborted()
      let response: Response
      try {
        response = await request(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: selectedModel,
            input: prompt,
            text: { format: { type: 'json_schema', name: 'workflow_output', strict: true, schema } },
          }),
          signal,
        })
      } catch (cause) {
        if (signal.aborted) throw signal.reason ?? cause
        throw new HarnessSdkError('LLM_REQUEST_FAILED', 'OpenAI request could not be completed.', true)
      }
      if (!response.ok) {
        throw new HarnessSdkError('LLM_REQUEST_FAILED', `OpenAI request failed with HTTP ${response.status}.`, response.status === 429 || response.status >= 500)
      }
      let payload: unknown
      try { payload = await response.json() }
      catch { throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'OpenAI returned invalid JSON.') }
      const text = outputText(payload)
      if (text === undefined) throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'OpenAI response did not contain output text.')
      try { return JSON.parse(text) as unknown }
      catch { throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'OpenAI returned output that was not JSON.') }
    },
  })
}

/** Resolve a shared OpenAI configuration or a per-step configuration map. */
export function createOpenAiLlmResolvers(config: OpenAiLlmConfig): ResolveLlm {
  if ('apiKey' in config) {
    const resolver = createOpenAiLlmResolver(config)
    return (context, execution) => {
      if (execution.apiKeyRef) throw new HarnessSdkError('DSL_LLM_CONFIG_MISSING', `OpenAI key reference '${execution.apiKeyRef}' has no host secret mapping.`)
      return resolver(context, execution)
    }
  }
  if ('apiKeys' in config) return (context, execution) => {
    const step = config.steps?.[context.nodeId]
    const apiKey = execution.apiKeyRef ? config.apiKeys[execution.apiKeyRef] : step?.apiKey
    if (!apiKey) throw new HarnessSdkError('DSL_LLM_CONFIG_MISSING', `No OpenAI key is configured for LLM step '${context.nodeId}'.`)
    const resolver = createOpenAiLlmResolver({
      apiKey,
      baseUrl: execution.baseUrl ?? step?.baseUrl ?? config.baseUrl,
      model: execution.model ?? step?.model ?? config.model,
      fetch: step?.fetch ?? config.fetch,
    })
    return resolver(context, execution)
  }
  const resolvers = new Map(Object.entries(config.steps).map(([stepId, options]) => [stepId, createOpenAiLlmResolver(options)]))
  return (context, execution) => {
    const resolver = resolvers.get(context.nodeId)
    if (!resolver) throw new HarnessSdkError('DSL_LLM_CONFIG_MISSING', `No OpenAI configuration is registered for LLM step '${context.nodeId}'.`)
    return resolver(context, execution)
  }
}

function normalizeEndpoint(baseUrl = 'https://api.openai.com/v1'): string {
  let url: URL
  try { url = new URL(baseUrl) }
  catch { throw new HarnessSdkError('INVALID_PARAMS', 'OpenAI base URL must be an absolute HTTP URL.') }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new HarnessSdkError('INVALID_PARAMS', 'OpenAI base URL must be an HTTP(S) URL without credentials, query or fragment.')
  }
  return `${url.href.replace(/\/+$/, '')}/responses`
}

function outputText(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const output = (payload as { output?: unknown }).output
  if (!Array.isArray(output)) return undefined
  const parts: string[] = []
  for (const item of output) {
    if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'message') continue
    const content = (item as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'output_text'
        && typeof (block as { text?: unknown }).text === 'string') {
        parts.push((block as { text: string }).text)
      }
    }
  }
  return parts.length ? parts.join('') : undefined
}
