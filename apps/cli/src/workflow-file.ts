import { basename, relative, resolve } from 'node:path'
import { inspectSwarmDslFile, loadSwarmDsl } from '@anureo/host/workspace-workflow'
import { HarnessSdkError } from '@anureo/sdk'
import type { WorkflowExecution } from './run'

type ResolveLlm = NonNullable<Parameters<typeof loadSwarmDsl>[5]>

function normalizeChatBaseUrl(value: string): string {
  const url = URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('expected an HTTP(S) Chat Completions base URL without credentials, query or fragment')
  }
  return url.href.replace(/\/+$/, '')
}

async function readChatContent(response: Response): Promise<string> {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = payload?.choices?.[0]?.message?.content
    if (typeof content === 'string') return content
    throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'Chat Completions did not return message content.')
  }
  if (!response.body) throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'Chat Completions returned an empty stream.')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  let content = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'Chat Completions stream ended before [DONE].')
      pending += value
      let boundary: RegExpExecArray | null
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const event = pending.slice(0, boundary.index)
        pending = pending.slice(boundary.index + boundary[0].length)
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (data === '[DONE]') return content
        if (!data) continue
        const chunk = JSON.parse(data) as { error?: unknown; choices?: Array<{ delta?: { content?: unknown }; finish_reason?: string }> }
        if (chunk.error) throw new HarnessSdkError('LLM_REQUEST_FAILED', 'Chat Completions returned a stream error.')
        const choice = chunk.choices?.[0]
        if (choice?.finish_reason === 'length') throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'Chat Completions reached the output token limit.')
        if (typeof choice?.delta?.content === 'string') content += choice.delta.content
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function chatCompletions(baseUrl: string): ResolveLlm {
  const allowedBase = normalizeChatBaseUrl(baseUrl)
  const endpoint = `${allowedBase}/chat/completions`
  return (_context, execution) => ({
    async complete({ model, prompt, schema, signal }) {
      if (execution.baseUrl && normalizeChatBaseUrl(execution.baseUrl) !== allowedBase) {
        throw new HarnessSdkError('DSL_LLM_CONFIG_MISSING', 'Workflow baseUrl does not match --llm-chat-base-url.')
      }
      if (!model) throw new HarnessSdkError('DSL_LLM_MODEL_REQUIRED', 'Set model on the LLM step.')
      const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream' })
      if (execution.apiKeyRef !== undefined) {
        const ref = execution.apiKeyRef
        if (!/^[a-zA-Z0-9_]+$/.test(ref)) {
          throw new HarnessSdkError('DSL_LLM_CONFIG_MISSING', 'apiKeyRef must use letters, digits or underscores for CLI runs.')
        }
        const variable = `ANUREO_LLM_API_KEY_${ref.toUpperCase()}`
        const apiKey = process.env[variable]?.trim()
        if (!apiKey) throw new HarnessSdkError('DSL_LLM_CONFIG_MISSING', `Set ${variable} for this workflow.`)
        headers.set('authorization', `Bearer ${apiKey}`)
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          stream: true,
          response_format: { type: 'json_schema', json_schema: { name: 'workflow_output', strict: true, schema } },
        }),
      })
      if (!response.ok) throw new HarnessSdkError('LLM_REQUEST_FAILED', `Chat Completions returned HTTP ${response.status}.`)
      try {
        return JSON.parse(await readChatContent(response)) as unknown
      } catch (cause) {
        signal.throwIfAborted()
        if (cause instanceof HarnessSdkError) throw cause
        throw new HarnessSdkError('LLM_INVALID_RESPONSE', 'Chat Completions returned invalid JSON.')
      }
    },
  })
}

export async function prepareWorkflowFile(cwd: string, path: string, input: string, signal: AbortSignal, llmChatBaseUrl?: string): Promise<WorkflowExecution> {
  const directory = resolve(cwd, '.anureo', 'compose')
  const file = relative(directory, resolve(cwd, path))
  if (file !== basename(file) || !file.endsWith('.workflow')) {
    throw new Error('expected a .workflow file directly inside the workspace .anureo/compose directory')
  }

  let args: unknown
  try {
    args = JSON.parse(input)
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('expected an object')
  } catch {
    throw new Error('--input must contain a JSON object')
  }

  signal.throwIfAborted()
  const inspected = await inspectSwarmDslFile(cwd, file, signal)
  signal.throwIfAborted()
  if (inspected.kind === 'diagnostics') {
    const diagnostics = inspected.diagnostics.map(({ line, column, code, message }) => `${path}:${line}:${column}: ${code} ${message}`)
    throw new Error(diagnostics.join('\n'))
  }
  const resolveLlm = llmChatBaseUrl === undefined ? undefined : chatCompletions(llmChatBaseUrl)
  return {
    prompt: `/compose dsl ${JSON.stringify({ file, revision: inspected.revision, args })}`,
    loadWorkflow: (name, revision, runSignal) => loadSwarmDsl(cwd, name, revision, runSignal, undefined, resolveLlm),
    signal,
  }
}
