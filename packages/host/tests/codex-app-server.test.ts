import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCodexAdapter } from '@anureo/adapter-codex'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection, type RuntimeRegistration } from '../src/index'
import { HarnessStore } from '../src/sqlite-bun'

test.each([
  ['waiting for approval', 'manual'],
  ['waiting for approval', 'automatic'],
  ['finishing while offline', 'automatic'],
  ['finishing during attachment', 'automatic'],
  ['daemon unavailable at startup', 'automatic'],
] as const)('a separate Codex app server survives Host restart while %s with %s recovery', async (scenario, recovery) => {
  const threadId = 'native-thread'
  const nativeTurnId = 'native-turn'
  let status: 'inProgress' | 'completed' | undefined
  let nativeStarts = 0
  let nativeResumes = 0
  const nativeAnswers: unknown[] = []
  const approval = { id: 'native-approval', method: 'item/commandExecution/requestApproval', params: {
    threadId, turnId: nativeTurnId, itemId: 'command', command: 'echo test', availableDecisions: ['accept', 'decline'],
  } }
  const daemon = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) { return server.upgrade(request) ? undefined : new Response(null, { status: 426 }) },
    websocket: {
      message(socket, raw) {
        const message = JSON.parse(raw.toString()) as { id?: string | number; method?: string; result?: unknown; error?: unknown }
        const send = (value: unknown) => socket.send(JSON.stringify(value))
        const reply = (result: unknown) => send({ id: message.id, result })
        const turn = () => ({ id: nativeTurnId, status, items: [] })
        const thread = () => ({ id: threadId, status: { type: status === 'inProgress' ? 'active' : status ? 'notLoaded' : 'idle' }, turns: status ? [turn()] : [] })
        switch (message.method) {
          case 'initialize': reply({ userAgent: 'codex/0.177.4' }); break
          case 'account/read': reply({ requiresOpenaiAuth: false }); break
          case 'thread/start':
          case 'thread/read': reply({ thread: thread() }); break
          case 'thread/resume':
            nativeResumes++
            if (scenario === 'finishing during attachment') status = 'completed'
            reply({ thread: thread() })
            if (status === 'inProgress') send(approval)
            break
          case 'thread/goal/get': reply({ goal: null }); break
          case 'turn/start':
            nativeStarts++
            status = 'inProgress'
            reply({ turn: turn() })
            send({ method: 'turn/started', params: { threadId, turn: turn() } })
            if (scenario === 'waiting for approval') send(approval)
            break
          case undefined:
            if (message.id !== approval.id) break
            nativeAnswers.push(message.result ?? message.error)
            status = 'completed'
            send({ method: 'turn/completed', params: { threadId, turn: turn() } })
            break
          default: if (message.id !== undefined) reply({})
        }
      },
    },
  })
  const directory = await mkdtemp(join(tmpdir(), 'anureo-codex-reattach-'))
  const options = { command: 'unused', version: '0.177.4', appServerUrl: `ws://127.0.0.1:${daemon.port}`, timeoutMs: 1_000 }
  const runtime: RuntimeRegistration = {
    id: 'codex', adapterId: 'codex', ownedRuntime: false, reattachRunning: true,
    create: () => createClient({ adapter: createCodexAdapter(options), identity: { adapterId: 'codex', runtimeConfigId: 'codex' },
      interactions: { approval: undefined }, runtime: { detachInteractions: true } }),
    async inspectExecution(binding, turnId) {
      const adapter = createCodexAdapter(options)
      try { return await adapter.inspectExecution(binding, turnId) }
      finally { await adapter.dispose() }
    },
  }
  let catalogs = 0
  const openHost = (startingUnavailable = false) => new HarnessHost({ store: new HarnessStore(join(directory, 'hx.sqlite')),
    projectRoot: () => directory, can: () => true, runtimes: [runtime],
    loadRuntimes: async () => [startingUnavailable && catalogs++ === 0 ? { ...runtime, available: false } : runtime] })
  const notifications: unknown[] = []
  const connection: HostConnection = { id: 'owner', principal: () => ({ userId: 'owner', mode: 'on' }), send: value => { notifications.push(value) } }
  const initialize = (host: HarnessHost) => host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
  async function pendingApproval(host: HarnessHost, sessionId: string) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const { interactions } = await host.request(connection, 'hx.interaction.list', { sessionId, state: 'pending' })
      if (interactions[0]) return interactions[0]
      await Bun.sleep(10)
    }
    throw new Error('Approval was not observed')
  }

  let host = openHost()
  try {
    await initialize(host)
    const sessionId = (await host.request(connection, 'hx.session.create', { projectId: 'p', runtimeConfigId: 'codex', idempotencyKey: 'create' })).sessionId!
    const submitted = await host.request(connection, 'hx.turn.start', { sessionId, expectedRevision: 1,
      idempotencyKey: 'turn', input: [{ type: 'text', text: 'work' }] })
    expect(submitted.state).toBe('completed')
    if (scenario === 'waiting for approval') await pendingApproval(host, sessionId)
    await host.close()
    expect(nativeAnswers).toEqual([])
    expect(status).toBe('inProgress')
    if (scenario === 'finishing while offline') status = 'completed'

    host = openHost(scenario === 'daemon unavailable at startup')
    await initialize(host)
    expect(host.publicSession(sessionId).status).toBe('recoveryRequired')
    await host.request(connection, 'hx.events.subscribe', { sessionId, afterSeq: host.publicSession(sessionId).latestSeq })
    if (recovery === 'manual') await host.request(connection, 'hx.session.reconcile', { sessionId })
    else host.startBackground()
    const staysRunning = scenario === 'waiting for approval' || scenario === 'daemon unavailable at startup'
    if (staysRunning) {
      const pending = await pendingApproval(host, sessionId)
      expect(host.publicSession(sessionId)).toMatchObject({ activeTurnId: submitted.turnId, status: 'running' })
      expect(notifications).toContainEqual(expect.objectContaining({ method: 'hx.event', params: expect.objectContaining({
        turnId: submitted.turnId, event: { type: 'host/recovery', payload: { stopped: false, reattached: true, turnId: submitted.turnId } },
      }) }))
      if (scenario === 'daemon unavailable at startup') expect(catalogs).toBeGreaterThan(1)
      const response = await host.request(connection, 'hx.interaction.respond', { sessionId, interactionId: pending.interactionId,
        expectedInteractionRevision: pending.revision, idempotencyKey: 'approval', response: { kind: 'approval', optionId: 'accept' } })
      expect(response.state).toBe('completed')
    }
    for (let attempt = 0; attempt < 100 && host.publicSession(sessionId).activeTurnId; attempt++) await Bun.sleep(10)
    const page = await host.request(connection, 'hx.events.read', { sessionId })
    expect(page.events.find(event => event.turnId === submitted.turnId && event.event.type === 'turn/completed'))
      .toMatchObject({ event: { payload: { status: 'completed' } } })
    expect(nativeStarts).toBe(1)
    expect(nativeAnswers).toEqual(staysRunning ? [{ decision: 'accept' }] : [])
    expect(nativeResumes).toBe(scenario === 'finishing while offline' ? 0 : 1)
    expect(host.publicSession(sessionId).status).toBe(staysRunning ? 'ready' : 'closed')
  } finally {
    await host.close()
    await daemon.stop(true)
    if (directory.startsWith(join(tmpdir(), 'anureo-codex-reattach-'))) {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch((error: NodeJS.ErrnoException) => {
        // Windows SQLite may keep its file handles until the test process exits.
        if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error
      })
    }
  }
})
