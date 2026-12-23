import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { ScriptedHarnessAdapter } from '@anureo/conformance'
import type { InputBlock } from '@anureo/protocol'
import { createClient, HarnessSdkError } from '@anureo/sdk'
import { HarnessHost, type HostConnection } from '../src/index'
import { HarnessStore } from '../src/sqlite-bun'

test('session delivery checks the current turn and gives native queue ownership exactly once', async () => {
  const adapter = new ScriptedHarnessAdapter({
    capabilities: { input: { delivery: ['native'] }, extensions: [{ name: 'x-anureo/session-interject', version: '1' }] },
  })
  const accepted: (readonly InputBlock[])[] = []
  const host = new HarnessHost({
    store: new HarnessStore(':memory:'),
    runtimes: [{ id: 'r', adapterId: 'acp', create: () => createClient({ adapter, identity: { adapterId: 'acp', runtimeConfigId: 'r' } }),
      async interject({ input }) { accepted.push(input); return { status: 'queued' } },
    }],
    projectRoot: () => tmpdir(),
    can: () => true,
  })
  const connection: HostConnection = { id: 'interjection-test', principal: () => ({ userId: 'u', mode: 'on' }), send: () => {} }
  const text = (value: string): InputBlock[] => [{ type: 'text', text: value }]
  try {
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const sessionId = (await host.request(connection, 'hx.session.create', { projectId: 'p', runtimeConfigId: 'r', idempotencyKey: 'create' })).sessionId!
    await adapter.backends.get(sessionId)!.emit({ type: 'turn/started', payload: { turnId: 'active' } })
    for (let attempt = 0; attempt < 100 && host.publicSession(sessionId).activeTurnId !== 'active'; attempt++) await Bun.sleep(10)
    expect(host.publicSession(sessionId).activeTurnId).toBe('active')

    const request = { sessionId, expectedTurnId: 'active', idempotencyKey: 'guide', input: text('Continue'), delivery: 'session' as const }
    const stale = await host.request(connection, 'hx.turn.steer', { ...request, expectedTurnId: 'other', idempotencyKey: 'stale' })
    expect(stale).toMatchObject({ state: 'failed', error: { code: 'TURN_MISMATCH' } })
    const exact = await host.request(connection, 'hx.turn.steer', { ...request, delivery: undefined, idempotencyKey: 'exact' })
    expect(exact).toMatchObject({ state: 'failed', error: { code: 'CAPABILITY_UNSUPPORTED' } })
    expect(accepted).toEqual([])
    const sent = await host.request(connection, 'hx.turn.steer', request)
    expect(sent).toMatchObject({ state: 'completed', result: { status: 'queued' } })
    expect(await host.request(connection, 'hx.turn.steer', request)).toEqual(sent)

    const queued = await host.request(connection, 'hx.queue.enqueue', {
      sessionId, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'enqueue', input: text('Also check tests'),
    })
    const moved = await host.request(connection, 'hx.queue.steer', {
      sessionId, expectedTurnId: 'active', expectedQueueRevision: host.queueSnapshot(sessionId).revision,
      itemId: queued.operationId, idempotencyKey: 'move', delivery: 'session',
    })
    expect(moved.state).toBe('completed')
    expect(host.queueSnapshot(sessionId).items.some(item => item.id === queued.operationId)).toBe(false)
    expect(accepted).toEqual([text('Continue'), text('Also check tests')])
    expect(adapter.calls).toEqual([])
    expect(host.publicSession(sessionId).activeTurnId).toBe('active')
    await adapter.backends.get(sessionId)!.emit({ type: 'turn/completed', payload: { turnId: 'active', status: 'completed' } })
  } finally { await host.close() }
})

test('native queue writes are authorized, bound to a runtime generation and replayed by idempotency key', async () => {
  const adapter = new ScriptedHarnessAdapter({ capabilities: { extensions: [{ name: 'x-anureo/grok-queue', version: '1' }] } })
  const nativeRow = { id: 'n1', text: 'original', position: 0, version: 2, kind: 'prompt' }
  let applied = 0
  const host = new HarnessHost({
    store: new HarnessStore(':memory:'),
    runtimes: [{
      id: 'r', adapterId: 'acp', create: () => createClient({ adapter, identity: { adapterId: 'acp', runtimeConfigId: 'r' } }),
      nativeQueue: {
        get: () => ({ entries: [nativeRow] }),
        async command(_client, _sessionId, command) {
          applied++
          if (command.action === 'clear') throw new HarnessSdkError('RESULT_UNKNOWN', 'No queue broadcast', false, true)
          return { status: 'observed', snapshot: { entries: [] } }
        },
      },
    }],
    projectRoot: () => tmpdir(),
    can: (principal, _projectId, role) => principal.userId === 'maintainer' || role === 'viewer',
  })
  const connection = (userId: string): HostConnection => ({ id: userId, principal: () => ({ userId, mode: 'on' }), send: () => {} })
  const maintainer = connection('maintainer'), viewer = connection('viewer')
  try {
    for (const client of [maintainer, viewer]) await host.request(client, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const created = await host.request(maintainer, 'hx.session.create', { projectId: 'p', runtimeConfigId: 'r', idempotencyKey: 'create' })
    const sessionId = created.sessionId!
    const removal = { sessionId, bindingGeneration: 1, idempotencyKey: 'remove', command: { action: 'remove' as const, id: 'n1', expectedVersion: 2 } }
    expect(await host.request(viewer, 'hx.nativeQueue.get', { sessionId })).toEqual({ bindingGeneration: 1, snapshot: { entries: [nativeRow] } })
    await expect(host.request(viewer, 'hx.nativeQueue.command', removal)).rejects.toMatchObject({ code: 'PROJECT_FORBIDDEN' })
    await expect(host.request(maintainer, 'hx.nativeQueue.command', { ...removal, bindingGeneration: 2 })).rejects.toMatchObject({ code: 'BINDING_GENERATION_MISMATCH' })
    expect(applied).toBe(0)

    const done = await host.request(maintainer, 'hx.nativeQueue.command', removal)
    expect(done).toMatchObject({ state: 'completed', result: { status: 'observed', snapshot: { entries: [] } } })
    expect(await host.request(maintainer, 'hx.nativeQueue.command', removal)).toEqual(done)
    await expect(host.request(maintainer, 'hx.nativeQueue.command', { ...removal, command: { ...removal.command, expectedVersion: 3 } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    expect(applied).toBe(1)

    const unknown = await host.request(maintainer, 'hx.nativeQueue.command', { sessionId, bindingGeneration: 1, idempotencyKey: 'clear', command: { action: 'clear' } })
    expect(unknown).toMatchObject({ state: 'unknown', outcomeUnknown: true })
    expect(await host.request(maintainer, 'hx.operation.get', { operationId: unknown.operationId })).toEqual(unknown)
    expect(host.publicSession(sessionId).status).toBe('ready')
  } finally { await host.close() }
})
