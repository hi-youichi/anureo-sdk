import { expect, test } from 'bun:test'
import { createClient, HarnessSdkError, type Client, type HarnessAdapter, type SessionMethod } from '@anureo/sdk'
import { AHP_PROTOCOL_CONTRACT, type AhpRequestMap, type AhpResultMap, type Capabilities, type SessionOpenParams } from '@anureo/protocol'
import { createSwarmAdapter, parseSwarmComposeOptions } from '../src'
import { beer } from '../src/compose'
import { agent, parallel } from '@anureo/workflow'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mkdir, mkdtemp, readdir, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const cwd = process.cwd()

/** In-test fake backend mirroring swarm.test.ts: respond decides every member/main answer. */
async function fixture(
  respond: (input: string, structured: boolean, prior: readonly string[], params: SessionOpenParams) => string | Promise<string>,
) {
  const opened: SessionOpenParams[] = []
  const submitted: string[] = []
  const capabilities: Capabilities = { input: { delivery: ['native'], interrupt: { targets: ['turn'], reportsPendingInputs: false } }, turn: { inputModalities: ['text'], outputSchema: true } }
  let nextTurn = 0
  const adapter: HarnessAdapter = {
    async initialize() { return { protocolVersion: 1, protocolContract: AHP_PROTOCOL_CONTRACT, runtime: { name: 'backend', version: '1', adapter: 'backend' }, capabilities } },
    async openSession(params, sink) {
      opened.push(params)
      const prior: string[] = []
      return {
        binding: { ...params.binding, nativeRef: { provider: 'backend', value: params.binding.sessionId } }, capabilities,
        async execute<M extends SessionMethod>(method: M, request: AhpRequestMap[M]): Promise<AhpResultMap[M]> {
          if (method === 'session/close') return { closed: true, observationClosed: true, executionStopped: 'confirmed' } as AhpResultMap[M]
          if (method !== 'input/submit') throw new HarnessSdkError('CAPABILITY_UNSUPPORTED')
          const { input, submissionId, outputSchema: schema } = request as AhpRequestMap['input/submit']
          const prompt = input.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
          const answer = await respond(prompt, !!schema, prior, params)
          submitted.push(prompt)
          prior.push(prompt)
          const turnId = `backend-turn-${++nextTurn}`
          const scope = { turnId }
          await sink.emit({ type: 'turn/started', payload: { ...scope, nativeTurnId: `native-${turnId}` } })
          const item = { id: `reused-${turnId}`, type: 'agentMessage' as const, phase: 'final' as const }
          await sink.emit({ type: 'item/started', payload: { item: { ...item, text: '' } } }, scope)
          await sink.emit({ type: 'item/delta', payload: { itemId: item.id, kind: 'text', text: answer } }, scope)
          await sink.emit({ type: 'item/completed', payload: { item: { ...item, text: answer } } }, scope)
          await sink.emit({ type: 'turn/completed', payload: { ...scope, status: 'completed' } })
          await sink.bindSubmission(submissionId, turnId)
          return { submissionId, disposition: 'dispatched' } as AhpResultMap[M]
        },
        async dispose() {},
      }
    },
    async dispose() {},
  }
  const client = await createClient({ adapter, identity: { adapterId: 'backend', runtimeConfigId: 'workflow-test' } })
  return { client, opened, submitted }
}

/** Answer with `done: <task>` by parsing the assignment JSON members receive. */
const echoTask = (log: string[], prefix = 'done: ') => async (input: string) => {
  const line = input.split('\n').find(candidate => candidate.startsWith('{'))
  const task = line ? (JSON.parse(line) as { task: string }).task : input
  log.push(task)
  return prefix + task
}

const memberServer = (params: SessionOpenParams) => {
  const config = params.mcpServers?.find(server => server.name === 'anureo-swarm-member' && server.type === 'http')
  if (!config || config.type !== 'http') throw new Error('member server missing')
  return config
}

const management = (params: SessionOpenParams) => {
  const config = params.mcpServers?.find(server => server.name === 'anureo-swarm' && server.type === 'http')
  if (!config || config.type !== 'http') throw new Error('management server missing')
  return config
}

async function withMcp(config: { url: string; headers?: Record<string, string> }, body: (
  call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  listTools: () => Promise<string[]>,
) => Promise<void>) {
  const client = new McpClient({ name: 'workflow-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }))
  try {
    await body(async (name, args) => {
      const result = await client.callTool({ name, arguments: args ?? {} })
      const text = (result.content as { type: string; text?: string }[]).find(block => block.type === 'text')?.text ?? ''
      if (result.isError) throw new Error(text)
      return JSON.parse(text) as Record<string, unknown>
    }, async () => (await client.listTools()).tools.map(tool => tool.name))
  } finally { await client.close() }
}

const swarmClient = (backend: Client, compose: Parameters<typeof createSwarmAdapter>[0]['compose']) =>
  createClient({ adapter: createSwarmAdapter({ backend, compose }), identity: { adapterId: 'swarm', runtimeConfigId: 'workflow-test' } })

test('host directive runs workflow steps as bees with journaled results and nested items', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'swarm-workflow-'))
  const tasks: string[] = []
  const backend = await fixture(echoTask(tasks))
  const client = await swarmClient(backend.client, {
    registrations: [{
      id: 'gather', description: 'Two step gather', revision: '1',
      run: async (args: { n: number }, ctx) => {
        const first = await beer(`first step ${args.n}`, { client: ctx.client, cwd: ctx.cwd })
        const second = await beer('second step', { client: ctx.client, cwd: ctx.cwd, instructions: 'Be concise.' })
        return { first, second }
      },
    }],
    journalDirectory: directory,
  })
  const session = await client.sessions.create({ cwd })
  const result = await (await session.submit({ input: '/workflow run gather {"n":7}' })).result({ timeoutMs: null })
  expect(result.status).toBe('completed')
  const payload = JSON.parse(result.text!) as { runId: string; status: string; steps: { started: number; settled: number; queued: number }; result: string }
  expect(payload.status).toBe('completed')
  expect(payload.steps).toEqual({ started: 2, settled: 2, queued: 0 })
  expect(JSON.parse(payload.result)).toEqual({ first: 'done: first step 7', second: 'done: second step' })
  expect(tasks).toEqual(['first step 7', 'second step'])
  const subagents = result.items.filter(item => item.type === 'subagent')
  expect(subagents).toHaveLength(2)
  expect(subagents.every(item => (item as { extensions?: { swarm?: { compose?: { runId: string; depth: number } } } }).extensions?.swarm?.compose?.runId === payload.runId)).toBe(true)
  expect((await readdir(join(directory, payload.runId))).sort()).toEqual(['journal.json', 'result.json', 'run.json'])
  await client.dispose()
})

test('steps queue behind the concurrency limit and pooled bees reuse one member session', async () => {
  const tasks: string[] = []
  const backend = await fixture(echoTask(tasks))
  const client = await swarmClient(backend.client, {
    registrations: [{
      id: 'pair', description: 'Parallel pair', revision: '1',
      run: async (_args: Record<string, never>, ctx) => parallel([1, 2].map(n => () => beer(`step ${n}`, { client: ctx.client, cwd: ctx.cwd, instructions: 'Same.' }))),
    }],
    maxConcurrentSteps: 1,
  })
  const session = await client.sessions.create({ cwd })
  const result = await (await session.submit({ input: '/workflow run pair' })).result({ timeoutMs: null })
  expect(result.status).toBe('completed')
  const payload = JSON.parse(result.text!) as { steps: { started: number; settled: number; queued: number } }
  expect(payload.steps).toEqual({ started: 2, settled: 2, queued: 0 })
  expect(tasks).toEqual(['step 1', 'step 2'])
  // Same pool key (backend route + model + instructions) reuses one bee and its member session.
  expect(backend.opened.filter(params => params.mcpServers?.some(server => server.name === 'anureo-swarm-member'))).toHaveLength(1)
  await client.dispose()
})

test('profile steps run on a pooled instance of a fixed Bee and keep its identity', async () => {
  const tasks: string[] = []
  const backend = await fixture(echoTask(tasks))
  const profiles = [{ id: 'tester', name: 'Tester', description: 'Tests', instructions: 'Check boundary cases.' }]
  const client = await createClient({
    adapter: createSwarmAdapter({
      backend: backend.client, profiles,
      compose: {
        registrations: [{
          id: 'fixed', description: 'Fixed profile steps', revision: '1',
          run: async (_args: Record<string, never>, ctx) => ({
            first: await beer('first', { client: ctx.client, cwd: ctx.cwd, profileId: 'tester' }),
            second: await beer('second', { client: ctx.client, cwd: ctx.cwd, profileId: 'tester', profileScope: undefined }),
            temporary: await beer('third', { client: ctx.client, cwd: ctx.cwd }),
            bad: await beer('fourth', { client: ctx.client, cwd: ctx.cwd, profileId: 'missing' }).catch(error => (error as HarnessSdkError).code),
            conflict: await beer('fifth', { client: ctx.client, cwd: ctx.cwd, profileId: 'tester', model: 'other' }).catch(error => (error as HarnessSdkError).code),
            scoped: await beer('sixth', { client: ctx.client, cwd: ctx.cwd, profileId: 'tester', profileScope: 'user' }).catch(error => (error as HarnessSdkError).code),
          }),
        }],
      },
    }),
    identity: { adapterId: 'swarm', runtimeConfigId: 'workflow-test' },
  })
  const session = await client.sessions.create({ cwd })
  const result = await (await session.submit({ input: '/compose run fixed' })).result({ timeoutMs: null })
  expect(result.status).toBe('completed')
  const payload = JSON.parse(result.text!) as { result: string }
  expect(JSON.parse(payload.result)).toEqual({
    first: 'done: first', second: 'done: second', temporary: 'done: third',
    bad: 'SWARM_INVALID_PROFILE', conflict: 'SWARM_INVALID_PROFILE', scoped: 'SWARM_INVALID_PROFILE',
  })
  const subagents = result.items.filter(item => item.type === 'subagent') as { name: string; extensions?: { swarm?: { kind: string; profileId?: string } } }[]
  const fixed = subagents.filter(item => item.extensions?.swarm?.profileId === 'tester')
  expect(fixed).toHaveLength(2)
  expect(fixed.every(item => item.name === 'Tester' && item.extensions?.swarm?.kind === 'fixed')).toBe(true)
  expect(subagents.filter(item => item.extensions?.swarm?.kind === 'temporary')).toHaveLength(1)
  // Both profile steps share one fixed-profile bee; the temporary step uses its own.
  const members = backend.opened.filter(params => params.mcpServers?.some(server => server.name === 'anureo-swarm-member'))
  expect(members).toHaveLength(2)
  expect(members.filter(params => params.instructions?.includes('Check boundary cases.'))).toHaveLength(1)
  await client.dispose()
})

test('profile options require a swarm client and a profile', async () => {
  const backend = await fixture(echoTask([]))
  await expect(beer('x', { client: backend.client, cwd, profileId: 'tester' })).rejects.toMatchObject({ code: 'SWARM_OPTION_REQUIRES_SWARM' })
  await backend.client.dispose()
})

test('workflow bees inherit the swarm session permission mode', async () => {
  const tasks: string[] = []
  const backend = await fixture(echoTask(tasks))
  const client = await swarmClient(backend.client, {
    registrations: [{
      id: 'inherit', description: 'Two pool keys', revision: '1',
      run: async (_args: Record<string, never>, ctx) => ({
        a: await beer('step a', { client: ctx.client, cwd: ctx.cwd }),
        b: await beer('step b', { client: ctx.client, cwd: ctx.cwd, instructions: 'Different.' }),
      }),
    }],
  })
  const session = await client.sessions.create({ cwd, permissionMode: 'read-only' })
  const result = await (await session.submit({ input: '/workflow run inherit' })).result({ timeoutMs: null })
  expect(result.status).toBe('completed')
  expect(tasks).toEqual(['step a', 'step b'])
  // The main session and every workflow step bee (both pool keys) carry the swarm session's permission mode verbatim.
  expect(backend.opened.map(params => params.permissionMode)).toEqual(['read-only', 'read-only', 'read-only'])
  await client.dispose()
})

test('workflow bees inherit config.permissionMode from the swarm session', async () => {
  const backend = await fixture(echoTask([]))
  const client = await swarmClient(backend.client, {
    registrations: [{
      id: 'inherit-config', description: 'One step', revision: '1',
      run: async (_args: Record<string, never>, ctx) => ({ a: await beer('step a', { client: ctx.client, cwd: ctx.cwd }) }),
    }],
  })
  const session = await client.sessions.create({ cwd, config: { permissionMode: 'read-only', custom: 'parent-only' } })
  const result = await (await session.submit({ input: '/workflow run inherit-config' })).result({ timeoutMs: null })
  expect(result.status).toBe('completed')
  const [main, step] = backend.opened
  expect(main.config).toEqual({ permissionMode: 'read-only', custom: 'parent-only' })
  // Only the permission is inherited; other parent config stays with the main session.
  expect(step.config).toEqual({ permissionMode: 'read-only' })
  await client.dispose()
})

test('façade sessions reject permission-mode overrides so steps inherit the swarm mode', async () => {
  const backend = await fixture(echoTask([]))
  const client = await swarmClient(backend.client, {
    registrations: [{
      id: 'override', description: 'Rejects overrides', revision: '1',
      run: async (_args: Record<string, never>, ctx) => await agent('step', { client: ctx.client, cwd: ctx.cwd, permissionMode: 'bypassPermissions' }),
    }],
  })
  const session = await client.sessions.create({ cwd, permissionMode: 'read-only' })
  const result = await (await session.submit({ input: '/workflow run override' })).result({ timeoutMs: null })
  expect(result.status).toBe('failed')
  expect((result as { error?: { code?: string } }).error?.code).toBe('SWARM_OPTION_UNSUPPORTED')
  // Only the main session opened; the rejected step never reached a bee.
  expect(backend.opened.map(params => params.permissionMode)).toEqual(['read-only'])
  await client.dispose()
})

test.each(['current', 'legacy'] as const)('resume replays %s journal steps without new member submissions', async journal => {
  const root = await mkdtemp(join(tmpdir(), 'swarm-compose-'))
  const directory = join(root, 'compose-runs')
  const legacyJournalDirectory = join(root, 'workflow-runs')
  const tasks: string[] = []
  const backend = await fixture(echoTask(tasks))
  const registration = {
    id: 'alpha', description: 'Single step', revision: '1',
    run: async (_args: Record<string, never>, ctx: import('../src/compose/types').SwarmComposeRunContext) => ({ a: await beer('alpha', { client: ctx.client, cwd: ctx.cwd }) }),
  }
  const client = await swarmClient(backend.client, { registrations: [registration], journalDirectory: directory, legacyJournalDirectory })
  const session = await client.sessions.create({ cwd })
  const first = await (await session.submit({ input: '/workflow run alpha' })).result({ timeoutMs: null })
  const firstPayload = JSON.parse(first.text!) as { runId: string; result: string }
  expect(JSON.parse(firstPayload.result)).toEqual({ a: 'done: alpha' })
  expect(tasks).toEqual(['alpha'])
  const firstItem = first.items.find(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
  expect(firstItem?.status).toBe('completed')
  if (journal === 'legacy') {
    await mkdir(legacyJournalDirectory)
    await rename(join(directory, firstPayload.runId), join(legacyJournalDirectory, firstPayload.runId))
  }
  const seen = new Set([firstItem?.id])
  for (let attempt = 0; attempt < 2; attempt++) {
    const resumed = await (await session.submit({ input: `/compose resume alpha ${firstPayload.runId}` })).result({ timeoutMs: null })
    const resumePayload = JSON.parse(resumed.text!)
    expect(resumePayload).toMatchObject({ runId: firstPayload.runId, composeId: 'alpha', steps: { started: 0, settled: 0 } })
    expect(JSON.parse(resumePayload.result)).toEqual({ a: 'done: alpha' })
    expect(resumed.items.filter(item => item.type === 'subagent')).toHaveLength(0)
    const card = resumed.items.find(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
    expect(card).toMatchObject({ status: 'completed', extensions: { swarm: { compose: { steps: { started: 0 } } } } })
    expect(seen.has(card?.id)).toBe(false)
    seen.add(card?.id)
  }
  // The journal replayed the step: no new member submission happened.
  expect(tasks).toEqual(['alpha'])
  await client.dispose()
})

test('member-triggered runs nest under the triggering task through the member server', async () => {
  const tasks: string[] = []
  const backend = await fixture(async (input, _structured, _prior, params) => {
    if (input.includes('start-child')) {
      const config = memberServer(params)
      let childResult = 'unset'
      try {
        await withMcp(config, async call => {
          const started = await call('workflow_run', { workflowId: 'child', args: { x: 1 } }) as { runId: string }
          for (let attempt = 0; attempt < 30; attempt++) {
            const status = await call('workflow_status', { runId: started.runId, timeoutMs: 1000 }) as { status: string; result?: string; error?: unknown }
            if (status.status !== 'running') {
              if (status.status !== 'completed') throw new Error(`child ${status.status}: ${JSON.stringify(status.error)}`)
              childResult = JSON.parse(status.result!).value
              return
            }
          }
          throw new Error('child never settled')
        })
      } catch {
        throw new Error('member workflow tools failed')
      }
      return `child said ${childResult}`
    }
    return await echoTask(tasks)(input)
  })
  const client = await swarmClient(backend.client, {
    registrations: [
      {
        id: 'parent', description: 'Parent run', revision: '1',
        run: async (_args: Record<string, never>, ctx) => ({ trigger: await beer('ask the member to start-child', { client: ctx.client, cwd: ctx.cwd, instructions: 'Coordinate.' }) }),
      },
      {
        id: 'child', description: 'Child run', revision: '1',
        run: async (args: { x: number }, ctx) => ({ value: `${await beer(`child step ${args.x}`, { client: ctx.client, cwd: ctx.cwd, instructions: 'Coordinate.' })}` }),
      },
    ],
  })
  const session = await client.sessions.create({ cwd })
  const result = await (await session.submit({ input: '/workflow run parent' })).result({ timeoutMs: null })
    expect(result.status).toBe('completed')
  const payload = JSON.parse(result.text!) as { result: string }
  expect(JSON.parse(payload.result).trigger).toBe('child said done: child step 1')
  const subagents = result.items.filter(item => item.type === 'subagent') as unknown as Array<{ id: string; parentItemId?: string; extensions?: { swarm?: { compose?: { runId: string; depth: number } } } }>
  expect(subagents).toHaveLength(2)
  const parentItem = subagents.find(item => item.extensions?.swarm?.compose?.depth === 0)!
  const childItem = subagents.find(item => item.extensions?.swarm?.compose?.depth === 1)!
  expect(parentItem).toBeDefined()
  expect(childItem).toBeDefined()
  expect(childItem.parentItemId).toBe(parentItem.id)
  await client.dispose()
})

test('a conversational turn starts and polls a Compose run and publishes its ordered activity', async () => {
  const tasks: string[] = []
  const backend = await fixture(async (input, _structured, _prior, params) => {
    if (input.includes('review the change')) {
      const config = management(params)
      let summary = ''
      try {
        await withMcp(config, async (call, listTools) => {
          const names = await listTools()
          expect(names.filter(name => /^(compose|workflow)_/.test(name))).toEqual(['compose_list', 'compose_run', 'compose_status'])
          expect(await call('compose_list')).toMatchObject({ composes: [{ id: 'single', argsSchema: { type: 'object', required: ['q'] } }] })
          expect(await call('workflow_list')).toEqual({ workflows: [{ id: 'single', description: 'Single step', revision: '1' }] })
          const started = await call('compose_run', { composeId: 'single', args: { q: 42 } }) as { runId: string }
          expect(started).toMatchObject({ composeId: 'single', status: 'running' })
          const status = await call('compose_status', { runId: started.runId, timeoutMs: 15000 }) as { status: string; result?: string; error?: unknown }
          expect(await call('workflow_status', { runId: started.runId })).toMatchObject({ workflowId: 'single', status: 'completed' })
          if (status.status !== 'completed') throw new Error(`run ${status.status}: ${JSON.stringify(status.error)}`)
          summary = JSON.parse(status.result!).answer
        })
      } catch {
        throw new Error('main workflow tools failed')
      }
      return `main saw ${summary}`
    }
    return await echoTask(tasks)(input)
  })
  const client = await swarmClient(backend.client, {
    registrations: [{
      id: 'single', description: 'Single step', revision: '1', argsSchema: z.object({ q: z.number() }),
      run: async (args: { q: number }, ctx) => ({ answer: await beer(`answer ${args.q}`, { client: ctx.client, cwd: ctx.cwd }) }),
    }],
  })
  const session = await client.sessions.create({ cwd })
  const events = [] as import('@anureo/protocol').AhpEvent[]
  const read = (async () => {
    for await (const event of session.events()) {
      events.push(event)
      if (event.type === 'turn/completed') break
    }
  })()
  const result = await (await session.submit({ input: 'Please review the change and report.' })).result({ timeoutMs: null })
  await read
  expect(result.status).toBe('completed')
  expect(result.text).toContain('main saw done: answer 42')
  const card = result.items.find(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
  expect(card).toMatchObject({ status: 'completed', extensions: { swarm: { compose: { composeId: 'single', steps: { started: 1, settled: 1, queued: 0 } } } } })
  expect(result.items.find(item => item.type === 'subagent')).toMatchObject({ extensions: { swarm: { compose: { runItemId: card?.id } } } })
  const activity = events.filter(event =>
    (event.type === 'item/started' || event.type === 'item/completed') && event.payload.item.id === card?.id
      || event.type === 'item/delta' && event.payload.itemId === card?.id)
  expect(activity.map(event => event.type)).toEqual(['item/started', 'item/delta', 'item/delta', 'item/delta', 'item/completed'])
  await client.dispose()
})

test('invalid directives and unknown workflows fail the turn explicitly', async () => {
  const backend = await fixture(echoTask([]))
  const client = await swarmClient(backend.client, { registrations: [{ id: 'noop', description: 'Noop', revision: '1', run: async () => 'ok' }] })
  const session = await client.sessions.create({ cwd })
  const malformed = await (await session.submit({ input: '/workflow run' })).result({ timeoutMs: null })
  expect(malformed.status).toBe('failed')
  expect((malformed as { error?: { code?: string } }).error?.code).toBe('SWARM_INVALID_ARGUMENTS')
  const unknown = await (await session.submit({ input: '/workflow run missing' })).result({ timeoutMs: null })
  expect(unknown.status).toBe('failed')
  expect((unknown as { error?: { code?: string } }).error?.code).toBe('SWARM_UNKNOWN_COMPOSE')
  // Options parse rejects duplicates and unknown limit types.
  const code = (fn: () => unknown) => { try { fn() } catch (cause) { return (cause as { code?: string }).code } }
  expect(parseSwarmComposeOptions({ registrations: [] })?.registrations).toEqual([])
  expect(code(() => parseSwarmComposeOptions({ registrations: [{ id: 'noop', description: 'Noop', revision: '1', run: async () => 'ok' }, { id: 'noop', description: 'Noop', revision: '1', run: async () => 'ok' }] }))).toBe('SWARM_INVALID_COMPOSE')
  expect(code(() => parseSwarmComposeOptions({ registrations: [{ id: 'noop', description: 'Noop', revision: '1', run: async () => 'ok' }], maxConcurrentSteps: 0 }))).toBe('SWARM_INVALID_COMPOSE')
  await client.dispose()
})

test('interrupt and close signal a Compose body before waiting for it to settle', async () => {
  for (const stop of ['interrupt', 'close'] as const) {
    const ready = Promise.withResolvers<void>()
    const backend = await fixture(echoTask([]))
    const client = await swarmClient(backend.client, { registrations: [{
      id: 'hold', description: 'Wait for cancellation', revision: '1',
      async run(_args, { signal }) {
        const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        ready.resolve()
        await stopped
        return 'stopped'
      },
    }] })
    try {
      const session = await client.sessions.create({ cwd })
      const turn = await session.submit({ input: '/compose run hold' })
      await ready.promise
      if (stop === 'interrupt') await turn.interrupt()
      else await session.close()
      const result = await turn.result({ timeoutMs: 3000 })
      expect(result.status).toBe('interrupted')
      expect(result.items.find(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run'))
        .toMatchObject({ status: 'interrupted', extensions: { swarm: { compose: { status: 'interrupted' } } } })
    } finally {
      await client.dispose()
      await backend.client.dispose()
    }
  }
}, 15_000)

test('without Compose configured, /compose and /workflow prompts reach the main agent', async () => {
  const seen: string[] = []
  const backend = await fixture(input => { seen.push(input); return 'main answer' })
  const client = await createClient({ adapter: createSwarmAdapter({ backend: backend.client }), identity: { adapterId: 'swarm', runtimeConfigId: 'workflow-test' } })
  try {
    const session = await client.sessions.create({ cwd })
    for (const prompt of ['/workflow the migration plan', '/compose']) {
      const result = await (await session.submit({ input: prompt })).result({ timeoutMs: 3000 })
      expect(result.status).toBe('completed')
      expect(result.text).toBe('main answer')
    }
    expect(seen).toHaveLength(2)
  } finally {
    await client.dispose()
    await backend.client.dispose()
  }
})

test('compose and the deprecated workflows option cannot both be set', async () => {
  const backend = await fixture(echoTask([]))
  try {
    const compose = { registrations: [{ id: 'noop', description: 'Noop', revision: '1', run: async () => 'ok' }] }
    expect(() => createSwarmAdapter({ backend: backend.client, compose, workflows: compose })).toThrow('Use either compose')
  } finally { await backend.client.dispose() }
})
