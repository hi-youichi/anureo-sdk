import { expect, test } from 'bun:test'
import { createClient, HarnessSdkError, type HarnessAdapter, type SessionMethod } from '@anureo/sdk'
import { AHP_PROTOCOL_CONTRACT, type AhpRequestMap, type AhpResultMap, type Capabilities, type SessionOpenParams } from '@anureo/protocol'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createSwarmAdapter } from '../src'

/** Backend modelled on Claude: interrupts target the session, never an atomically matched turn. */
async function sessionOnlyBackend(options: {
  /** What the main session does after delegating. 'hold' waits for an interrupt; 'finish' completes its own turn. */
  main: 'hold' | 'finish'
  /** A member that ignores interrupts and never completes its turn. */
  stuckMember?: boolean
  /** Complete member turns and wait for the test to release the first close. */
  firstClose?: { started(): void; wait: Promise<void> }
  onDelegated: () => void
}) {
  const capabilities: Capabilities = {
    input: { delivery: ['native'], interrupt: { targets: ['session'], reportsPendingInputs: false } },
    turn: { inputModalities: ['text'], outputSchema: true },
  }
  const log: string[] = []
  let nextTurn = 0
  let firstMember = true
  const adapter: HarnessAdapter = {
    async initialize() {
      return { protocolVersion: 1, protocolContract: AHP_PROTOCOL_CONTRACT, runtime: { name: 'session-only', version: '1', adapter: 'session-only' }, capabilities }
    },
    async openSession(params: SessionOpenParams, sink) {
      const role = params.mcpServers?.length ? 'main' : 'member'
      const deferredClose = role === 'member' && firstMember ? options.firstClose : undefined
      if (role === 'member') firstMember = false
      let active: string | undefined
      return {
        binding: { ...params.binding, nativeRef: { provider: 'session-only', value: `native-${params.binding.sessionId}` } }, capabilities,
        async execute<M extends SessionMethod>(method: M, request: AhpRequestMap[M]): Promise<AhpResultMap[M]> {
          log.push(`${role}:${method}`)
          if (method === 'session/close') {
            deferredClose?.started()
            await deferredClose?.wait
            return { closed: true, observationClosed: true, executionStopped: 'unconfirmed' } as AhpResultMap[M]
          }
          if (method === 'turn/interrupt') throw new HarnessSdkError('CAPABILITY_UNSUPPORTED', 'Interrupts target the session')
          if (method === 'session/interrupt') {
            if (role === 'member' && options.stuckMember) return { accepted: true } as AhpResultMap[M]
            const turnId = active
            active = undefined
            if (turnId) await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'interrupted' } })
            return { accepted: true } as AhpResultMap[M]
          }
          if (method !== 'input/submit') throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
          const { submissionId } = request as AhpRequestMap['input/submit']
          const turnId = active = `${role}-turn-${++nextTurn}`
          await sink.emit({ type: 'turn/started', payload: { turnId, nativeTurnId: `native-${turnId}` } })
          await sink.bindSubmission(submissionId, turnId)
          if (role === 'main') {
            void (async () => {
              const config = params.mcpServers!.find(server => server.name === 'anureo-swarm')
              if (!config || config.type !== 'http') throw new Error('Missing management server')
              const mcp = new McpClient({ name: 'test-main', version: '1' })
              try {
                await mcp.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }))
                const call = async (name: string, args: Record<string, unknown>) => {
                  const result = await mcp.callTool({ name, arguments: args })
                  const [{ text }] = result.content as { text: string }[]
                  if (result.isError) throw new Error(text)
                  return JSON.parse(text)
                }
                const delegate = async () => {
                  const bee = await call('bee_create', { role: 'tester', name: 'Tester' })
                  const task = await call('bee_delegate', { beeId: bee.beeId, task: 'Inspect', context: 'SDK repository', constraints: 'Read only', expectedOutput: 'Findings' })
                  return { beeId: bee.beeId, taskId: task.taskId }
                }
                const task = await delegate()
                options.onDelegated()
                if (options.firstClose) {
                  const completeAndClose = async ({ beeId, taskId }: typeof task) => {
                    expect(await call('bee_wait', { taskId })).toMatchObject({ state: 'completed' })
                    expect(await call('bee_close', { beeId })).toEqual({ closed: true })
                    expect(await call('bee_status', { taskId })).toMatchObject({ state: 'completed' })
                  }
                  await completeAndClose(task)
                  await completeAndClose(await delegate())
                }
                if (options.main === 'finish') {
                  active = undefined
                  await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
                }
              } finally { await mcp.close().catch(() => {}) }
            })().catch(() => {})
          } else if (options.firstClose) {
            active = undefined
            await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
          }
          return { submissionId, disposition: 'dispatched' } as AhpResultMap[M]
        },
        async dispose() {
          if (deferredClose) log.push('first-member:dispose')
        },
      }
    },
    async dispose() {},
  }
  return { client: await createClient({ adapter, identity: { adapterId: 'session-only', runtimeConfigId: 'test' } }), log }
}

test('outer interrupt reaches session-only backends for the main and its members', async () => {
  let delegated!: () => void
  const ready = new Promise<void>(resolve => { delegated = resolve })
  const backend = await sessionOnlyBackend({ main: 'hold', onDelegated: () => delegated() })
  const client = await createClient({ adapter: createSwarmAdapter({ backend: backend.client }), identity: { adapterId: 'swarm', runtimeConfigId: 'test' } })
  try {
    const session = await client.sessions.create({ cwd: process.cwd() })
    const turn = await session.submit({ input: 'Inspect' })
    await ready
    await turn.interrupt()
    expect((await turn.result()).status).toBe('interrupted')
    expect(backend.log).toContain('main:session/interrupt')
    expect(backend.log).toContain('member:session/interrupt')
  } finally { await client.dispose(); await backend.client.dispose() }
}, 30_000)

test('a member that never confirms its stop ends the turn as unknown instead of hanging', async () => {
  let delegated!: () => void
  const ready = new Promise<void>(resolve => { delegated = resolve })
  const backend = await sessionOnlyBackend({ main: 'finish', stuckMember: true, onDelegated: () => delegated() })
  const client = await createClient({ adapter: createSwarmAdapter({ backend: backend.client, limits: { settleTimeoutMs: 300 } }), identity: { adapterId: 'swarm', runtimeConfigId: 'test' } })
  try {
    const session = await client.sessions.create({ cwd: process.cwd() })
    const turn = await session.submit({ input: 'Inspect' })
    await ready
    const started = Date.now()
    // The member's native stop confirmation alone takes 5s; the swarm must not wait for it.
    const result = await Promise.race([turn.result(), new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 3_000))])
    expect(result).not.toBe('hung')
    expect(Date.now() - started).toBeLessThan(3_000)
    if (result === 'hung') return
    expect(result.status).toBe('failed')
    if (result.status !== 'completed') expect(result.error?.outcomeUnknown).toBe(true)
    await expect(session.submit({ input: 'Continue' })).rejects.toThrow()
  } finally { await client.dispose(); await backend.client.dispose() }
}, 30_000)

test('a completed member waits for close before releasing its slot and the main session continues', async () => {
  const closing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const backend = await sessionOnlyBackend({ main: 'finish', firstClose: { started: closing.resolve, wait: release.promise }, onDelegated() {} })
  const client = await createClient({ adapter: createSwarmAdapter({ backend: backend.client, limits: { maxBees: 1 } }), identity: { adapterId: 'swarm', runtimeConfigId: 'test' } })
  try {
    const session = await client.sessions.create({ cwd: process.cwd() })
    const first = await session.submit({ input: 'Inspect' })
    await closing.promise
    expect(backend.log).not.toContain('first-member:dispose')
    release.resolve()
    expect((await first.result({ timeoutMs: 8_000 })).status).toBe('completed')
    const second = await session.submit({ input: 'Continue' })
    expect((await second.result({ timeoutMs: 8_000 })).status).toBe('completed')
    expect(backend.log).toContain('first-member:dispose')
    expect(backend.log.filter(entry => entry === 'member:input/submit')).toHaveLength(4)
  } finally {
    release.resolve()
    await client.dispose()
    await backend.client.dispose()
  }
}, 20_000)
