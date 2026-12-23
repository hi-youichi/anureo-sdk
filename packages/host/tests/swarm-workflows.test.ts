import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { swarmWorkflowOptions } from '../src/swarm-workflows'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'
import type { Item, JsonValue, McpServer, ToolCallItem } from '@anureo/protocol'
import { HarnessHost, type HostConnection } from '../src/host'
import { HarnessStore } from '../src/sqlite-bun'
import type { HostEvent } from '../src/protocol'

test('discovers legacy and default registrations from the existing Host directory', async () => {
  const project = await mkdtemp(join(tmpdir(), 'anureo-host-compose-'))
  try {
    const directory = join(project, '.anureo', 'workflows')
    await mkdir(directory, { recursive: true })
    const registration = (id: string) => `{ id: '${id}', description: '${id}', revision: '1', run: async () => '${id}' }`
    await Promise.all([
      writeFile(join(directory, 'a-legacy.mjs'), `export const workflow = ${registration('legacy')}`),
      writeFile(join(directory, 'b-compose.mjs'), `export default ${registration('compose')}`),
      writeFile(join(directory, 'c-both.mjs'), `export const workflow = ${registration('named')}; export default ${registration('ignored')}`),
    ])
    const options = await swarmWorkflowOptions(project)
    expect(options?.registrations?.map(({ id }) => id)).toEqual(['legacy', 'compose', 'named'])
    expect(options?.journalDirectory).toBe(join(project, '.anureo', 'compose-runs'))
    expect(options?.legacyJournalDirectory).toBe(join(project, '.anureo', 'workflow-runs'))
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test.each(['registered', 'file'] as const)('Host runs a %s Compose and replays its bees and main tools without duplicate management calls', async source => {
  const project = await mkdtemp(join(tmpdir(), 'anureo-host-compose-events-'))
  const store = new HarnessStore(':memory:')
  let endpoint: Extract<McpServer, { type: 'http' }> | undefined
  const tasks = ['Inspect project changes', 'Check related tests']
  const membersReleased = Promise.withResolvers<void>()
  const file = join(project, '.anureo', 'compose', 'review.ts')
  let sessionId: string
  let callId = 0
  async function call(name: string, args: Record<string, unknown>) {
    if (!endpoint) throw new Error('Compose endpoint is missing')
    const response = await fetch(endpoint.url, {
      method: 'POST', headers: { ...endpoint.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++callId, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }
    if (result.isError) throw new Error(result.content[0]?.text)
    return JSON.parse(result.content[0]!.text)
  }
  const host: HarnessHost = new HarnessHost({
    store, projectRoot: () => project, can: () => true,
    projection: {
      version: 1,
      create() {
        let events: HostEvent[] = []
        return {
          get lastSeq() { return events.at(-1)?.hostSeq ?? 0 },
          apply(event) { events.push(event) },
          restore(checkpoint) { events = checkpoint as unknown as HostEvent[]; return true },
          reset() { events = [] },
          serialize() { return events as unknown as JsonValue },
          snapshot() {
            const turns = new Map<string, { item: Item }[]>()
            for (const { turnId, event } of events) {
              if (!turnId || event.type !== 'item/completed') continue
              const items = turns.get(turnId) ?? []
              items.push({ item: event.payload.item })
              turns.set(turnId, items)
            }
            return [...turns].map(([id, items]) => ({ id, items }))
          },
        }
      },
    },
    allowComposeFiles: ({ projectId }) => source === 'file' && projectId === 'project',
    runtimes: [{
      id: 'fake', adapterId: 'scripted',
      create: () => createClient({
        identity: { adapterId: 'scripted', runtimeConfigId: 'fake' },
        adapter: createScriptedAdapter({
          async onOpen(params) {
            const server = params.mcpServers?.find(server => server.name === 'anureo-swarm')
            if (server?.type === 'http') endpoint = server
          },
          async execute(request, sink) {
            if (request.method !== 'input/submit') return
            const input = request.params.input.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
            if (input !== 'Review my changes') {
              await membersReleased.promise
              const task = tasks.find(candidate => input.includes(candidate))
              expect(task).toBeDefined()
              const turnId = 'native-member'
              await sink.emit({ type: 'turn/started', payload: { turnId } })
              await sink.emit({ type: 'item/completed', payload: { item: { type: 'agentMessage', id: 'answer', phase: 'final', text: 'Evidence for ' + task } } }, { turnId })
              await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
              return { submissionId: request.params.submissionId, accepted: true, disposition: 'started', turnId }
            }
            const turnId = 'native-main'
            await sink.emit({ type: 'turn/started', payload: { turnId } })
            const command: ToolCallItem = { id: 'native-command', type: 'toolCall', kind: 'command', title: 'Check changes', status: 'running' }
            await sink.emit({ type: 'item/started', payload: { item: command } }, { turnId })
            await sink.emit({ type: 'item/delta', payload: { itemId: command.id, kind: 'output', text: 'Check failed' } }, { turnId })
            await sink.emit({ type: 'item/completed', payload: { item: { ...command, status: 'failed', output: 'Check failed', extensions: { toolExecution: { exitCode: 1 } } } } }, { turnId })
            await sink.emit({ type: 'item/completed', payload: { item: {
              id: 'native-edit', type: 'toolCall', kind: 'fileChange', title: 'Edit file', status: 'completed',
              locations: [{ path: 'example.ts' }],
            } } }, { turnId })
            const management: ToolCallItem = {
              id: 'native-compose', type: 'toolCall', kind: 'mcp', title: 'Run Compose', status: 'running',
              mcp: { server: 'anureo-swarm', tool: 'compose_run' },
            }
            await sink.emit({ type: 'item/started', payload: { item: management } }, { turnId })
            if (source === 'file') {
              await mkdir(join(project, '.anureo', 'compose'), { recursive: true })
              await writeFile(file, 'export default { id: "review", description: "Review the project", revision: "1", run: (args, ctx) => Promise.all(args.tasks.map(task => ctx.beer(task, { name: task }))) }')
              await expect(call('compose_run', { path: '.anureo/compose/../review.ts' })).rejects.toThrow('SWARM_COMPOSE_FILE_PATH_INVALID')
              await expect(call('compose_run', { path: '.anureo/compose/review.ts', composeId: 'review' })).rejects.toThrow('SWARM_INVALID_ARGUMENTS')
            } else {
              await expect(call('compose_run', { path: '.anureo/compose/review.ts' })).rejects.toThrow('SWARM_INVALID_ARGUMENTS')
            }
            const target = source === 'file' ? { path: '.anureo/compose/review.ts' } : { composeId: 'review' }
            const { runId } = await call('compose_run', { ...target, args: { tasks } })
            const deadline = Date.now() + 4000
            try {
              for (;;) {
                const { subagents } = await host.request(connection, 'hx.subagents.list', { sessionId })
                if (subagents.length === tasks.length) {
                  expect(subagents.every(bee => bee.status === 'running' && bee.canOpen)).toBe(true)
                  break
                }
                if (Date.now() >= deadline) throw new Error('Running Compose bees did not appear in the main session')
                await Bun.sleep(10)
              }
            } finally {
              membersReleased.resolve()
            }
            await sink.emit({ type: 'item/completed', payload: { item: { ...management, status: 'completed' } } }, { turnId })
            const status = await call('compose_status', { runId, timeoutMs: 3000 })
            expect(status.status).toBe('completed')
            await sink.emit({ type: 'item/completed', payload: { item: { type: 'agentMessage', id: 'answer', phase: 'final', text: 'Review complete' } } }, { turnId })
            await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
            return { submissionId: request.params.submissionId, accepted: true, disposition: 'started', turnId }
          },
        }),
      }),
    }],
  })
  const events: HostEvent['event'][] = []
  const finished = Promise.withResolvers<void>()
  const connection: HostConnection = {
    id: 'compose', principal: () => ({ userId: 'author', mode: 'on' }),
    send(message) {
      if (message.method !== 'hx.event') return
      const event = (message.params as { event: HostEvent['event'] }).event
      events.push(event)
      if (event.type === 'turn/completed') finished.resolve()
    },
  }
  try {
    if (source === 'registered') {
      const directory = join(project, '.anureo', 'workflows')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'review.mjs'), 'export default { id: "review", description: "Review the project", revision: "1", run: (args, ctx) => Promise.all(args.tasks.map(task => ctx.beer(task, { name: task }))) }')
    }
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const retired = await host.handle(connection, {
      id: 1, method: 'hx.compose.dsl.inspect', params: { sessionId: 'retired' },
    })
    expect(retired).toMatchObject({ id: 1, error: { code: -32601, data: { code: 'METHOD_NOT_FOUND' } } })
    const opened = await host.request(connection, 'hx.session.create', {
      projectId: 'project', runtimeConfigId: 'fake', executionMode: 'swarm', idempotencyKey: 'create',
    })
    sessionId = opened.sessionId!
    await host.request(connection, 'hx.events.subscribe', { sessionId, afterSeq: 0 })
    await host.request(connection, 'hx.turn.start', {
      sessionId, expectedRevision: store.session(sessionId).revision, idempotencyKey: 'review',
      input: [{ type: 'text', text: 'Review my changes' }],
    })
    await finished.promise
    const results = events.flatMap(event => event.type === 'item/completed' ? [event.payload.item] : [])
    const command = results.find(item => item.type === 'toolCall' && item.kind === 'command')
    expect(command).toMatchObject({ status: 'failed', output: 'Check failed', extensions: { toolExecution: { exitCode: 1 } } })
    expect(command?.id).not.toBe('native-command')
    const commandEvents = events.filter(event => event.type === 'item/delta' ? event.payload.itemId === command?.id :
      (event.type === 'item/started' || event.type === 'item/completed') && event.payload.item.id === command?.id)
    expect(commandEvents.map(event => event.type)).toEqual(['item/started', 'item/delta', 'item/completed'])
    expect(results.find(item => item.type === 'toolCall' && item.kind === 'fileChange')).toMatchObject({
      status: 'completed', locations: [{ path: 'example.ts' }],
    })
    const cards = results.filter(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
    expect(cards).toHaveLength(1)
    const [card] = cards
    expect(card).toMatchObject({ extensions: { swarm: { compose: { status: 'completed', composeId: 'review' } } } })
    expect(results.find(item => item.type === 'subagent')).toMatchObject({
      extensions: { coworkSubagent: { canOpen: true }, swarm: { compose: { runItemId: card?.id } } },
    })
    const { subagents } = await host.request(connection, 'hx.subagents.list', { sessionId })
    expect(subagents.map(bee => bee.task).sort()).toEqual([...tasks].sort())
    for (const bee of subagents) {
      expect(bee.status).toBe('completed')
      const { history } = await host.request(connection, 'hx.subagents.history', { sessionId, childSessionId: bee.sessionId })
      expect(history.items.some(({ item }) => item.type === 'agentMessage' && item.text === 'Evidence for ' + bee.task)).toBe(true)
    }
    const persisted = await host.request(connection, 'hx.events.read', { sessionId, afterSeq: 0 })
    expect(persisted.events.map(({ event }) => event)).toEqual(events)
  } finally {
    membersReleased.resolve()
    await host.close()
    await rm(project, { recursive: true, force: true })
  }
}, 15_000)
