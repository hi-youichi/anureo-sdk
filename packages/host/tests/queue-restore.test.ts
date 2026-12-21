import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScriptedHarnessAdapter } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection, type HostOptions } from '../src/index'
import { HarnessStore } from '../src/sqlite-bun'

const connection: HostConnection = {
  id: 'queue-restore-test',
  principal: () => ({ userId: 'u', mode: 'on' }),
  send: () => {},
}

function makeHost(options: Partial<HostOptions> = {}) {
  const adapter = new ScriptedHarnessAdapter()
  const host = new HarnessHost({
    runtimes: [{
      id: 'r',
      adapterId: 'codex',
      create: () => createClient({ adapter, identity: { adapterId: 'codex', runtimeConfigId: 'r' } }),
    }],
    projectRoot: () => tmpdir(),
    can: () => true,
    ...options,
    store: options.store ?? new HarnessStore(':memory:'),
  })
  return { host, adapter }
}

function initialize(host: HarnessHost) {
  return host.request(connection, 'hx.initialize', {
    protocolVersions: [1],
    clientInfo: { name: 'queue-restore-test', version: '1' },
  })
}

async function createPausedQueue(host: HarnessHost, config = {}) {
  const created = await host.request(connection, 'hx.session.create', {
    projectId: 'p', runtimeConfigId: 'r', idempotencyKey: 'create', config,
  })
  expect(created.state).toBe('completed')
  const sessionId = created.sessionId!
  const paused = await host.request(connection, 'hx.queue.pause', {
    sessionId, expectedQueueRevision: 0, idempotencyKey: 'pause',
  })
  expect(paused.state).toBe('completed')
  return sessionId
}

const textInput = (text: string) => [{ type: 'text' as const, text }]

async function enqueue(host: HarnessHost, sessionId: string, text: string) {
  const result = await host.request(connection, 'hx.queue.enqueue', {
    sessionId, expectedQueueRevision: host.queueSnapshot(sessionId).revision,
    idempotencyKey: text, input: textInput(text),
  })
  expect(result.state).toBe('completed')
  return host.queueSnapshot(sessionId).items.at(-1)!.id
}

async function remove(host: HarnessHost, sessionId: string, itemId: string, idempotencyKey: string) {
  const result = await host.request(connection, 'hx.queue.remove', {
    sessionId, itemId, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey,
  })
  expect(result.state).toBe('completed')
  return result.operationId
}

test('restore uses the original execution snapshot and neighbors after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hx-queue-restore-'))
  const database = join(directory, 'host.db')
  const resolved = textInput('resolved snapshot')
  const options: Pick<HostOptions, 'resolveInput'> = {
    resolveInput: async ({ input, references }) =>
      references.length ? [...input, ...resolved] : input,
  }
  let { host } = makeHost({ ...options, store: new HarnessStore(database) })
  try {
    expect(await initialize(host)).toMatchObject({ features: expect.arrayContaining(['queue-restore-v1']) })
    const sessionId = await createPausedQueue(host, { model: 'captured' })
    const first = await enqueue(host, sessionId, 'First')
    const middleResult = await host.request(connection, 'hx.queue.enqueue', {
      sessionId, expectedQueueRevision: host.queueSnapshot(sessionId).revision,
      idempotencyKey: 'middle', input: textInput('Middle'),
      references: [{ type: 'workspace-file', resourceKey: 'notes.md' }],
      overrides: { model: 'override' },
      outputSchema: { type: 'object' },
    })
    expect(middleResult.state).toBe('completed')
    const middle = host.queueSnapshot(sessionId).items.at(-1)!.id
    const last = await enqueue(host, sessionId, 'Last')
    const { updatedAt: _previousUpdate, ...original } = host.store.queueItem(sessionId, middle)
    expect(original.executionInput).toEqual([...textInput('Middle'), ...resolved])
    const removal = await remove(host, sessionId, middle, 'remove-middle')
    expect(host.queueSnapshot(sessionId).items.map(item => item.id)).toEqual([first, last])

    await host.close()
    const reopened = makeHost({ store: new HarnessStore(database) })
    host = reopened.host
    await initialize(host)
    const previousRevision = host.queueSnapshot(sessionId).revision
    const reordered = await host.request(connection, 'hx.queue.reorder', {
      sessionId, expectedQueueRevision: previousRevision, idempotencyKey: 'reorder', itemIds: [last, first],
    })
    expect(reordered.state).toBe('completed')
    const params = {
      sessionId, itemId: middle, removeOperationId: removal,
      expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'undo',
    }
    await expect(host.request(connection, 'hx.queue.restore', { ...params, expectedQueueRevision: previousRevision }))
      .rejects.toMatchObject({ code: 'QUEUE_REVISION_CONFLICT' })
    const restored = await host.request(connection, 'hx.queue.restore', params)
    expect(restored.state).toBe('completed')
    expect(await host.request(connection, 'hx.queue.restore', params)).toEqual(restored)
    const queue = host.queueSnapshot(sessionId)
    expect(queue.paused).toBe(true)
    expect(queue.items.map(item => item.id)).toEqual([middle, last, first])
    expect(queue.items[0]).not.toHaveProperty('removal')
    expect(queue.items[0]).not.toHaveProperty('executionInput')
    const { updatedAt: _restoredUpdate, ...record } = host.store.queueItem(sessionId, middle)
    expect(record).toEqual(original)
    expect(reopened.adapter.calls.filter(call => call.method === 'input/submit')).toHaveLength(0)

    const latestRemoval = await remove(host, sessionId, middle, 'remove-again')
    const nextRestore = { ...params, expectedQueueRevision: host.queueSnapshot(sessionId).revision }
    expect(await host.request(connection, 'hx.queue.restore', { ...nextRestore, idempotencyKey: 'old-receipt' }))
      .toMatchObject({ state: 'failed', error: { code: 'QUEUE_REMOVAL_UNAVAILABLE' } })
    expect(await host.request(connection, 'hx.queue.restore', {
      ...nextRestore, idempotencyKey: 'new-receipt', removeOperationId: latestRemoval,
    })).toMatchObject({ state: 'completed' })
  } finally {
    await host.close()
    // Bun SQLite may hold finalized statements until collection on Windows.
    Bun.gc(true)
    for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
    rmdirSync(directory)
  }
})

test('dispatch rechecks the queue head when a removed item returns while validation is in flight', async () => {
  let hold = false
  let markEntered!: () => void
  let unblock!: () => void
  const entered = new Promise<void>(resolve => { markEntered = resolve })
  const release = new Promise<void>(resolve => { unblock = resolve })
  const { host, adapter } = makeHost({
    async validateConfig() {
      if (hold) {
        hold = false
        markEntered()
        await release
      }
    },
  })
  try {
    await initialize(host)
    const sessionId = await createPausedQueue(host)
    const first = await enqueue(host, sessionId, 'First')
    const second = await enqueue(host, sessionId, 'Second')
    hold = true
    const resumed = await host.request(connection, 'hx.queue.resume', {
      sessionId, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'resume',
    })
    expect(resumed.state).toBe('completed')
    await entered
    const receipt = await remove(host, sessionId, first, 'remove')
    const restored = await host.request(connection, 'hx.queue.restore', {
      sessionId, itemId: first, removeOperationId: receipt,
      expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'restore',
    })
    expect(restored.state).toBe('completed')
    const reordered = await host.request(connection, 'hx.queue.reorder', {
      sessionId, expectedQueueRevision: host.queueSnapshot(sessionId).revision,
      idempotencyKey: 'reorder', itemIds: [second, first],
    })
    expect(reordered.state).toBe('completed')
    unblock()
    for (let attempt = 0; attempt < 100 && !adapter.calls.some(call => call.method === 'input/submit'); attempt++) {
      await Bun.sleep(10)
    }
    expect(adapter.calls.find(call => call.method === 'input/submit'))
      .toMatchObject({ params: { input: textInput('Second') } })
  } finally {
    unblock()
    await host.close()
  }
})

test('sends only the chosen item from a paused queue and keeps the operation idempotent', async () => {
  const { host, adapter } = makeHost()
  try {
    expect(await initialize(host)).toMatchObject({ features: expect.arrayContaining(['queue-dispatch-v1']) })
    const sessionId = await createPausedQueue(host)
    const first = await enqueue(host, sessionId, 'Keep queued')
    const selected = await enqueue(host, sessionId, 'Send once')
    const params = { sessionId, itemId: selected, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'send-once' }
    const receipt = await host.request(connection, 'hx.queue.dispatch', params)
    expect(receipt.state).toBe('completed')
    expect(await host.request(connection, 'hx.queue.dispatch', params)).toEqual(receipt)
    for (let attempt = 0; attempt < 100 && host.queueSnapshot(sessionId).items.some(item => item.id === selected); attempt++) {
      await Bun.sleep(10)
    }
    expect(host.queueSnapshot(sessionId)).toMatchObject({ paused: true, items: [{ id: first, state: 'queued' }] })
    expect(adapter.calls.filter(call => call.method === 'input/submit')).toMatchObject([{ params: { input: textInput('Send once') } }])
    expect(adapter.calls.filter(call => call.method === 'turn/interrupt')).toHaveLength(0)
  } finally {
    await host.close()
  }
})

test('a permission downgrade invalidates a removed elevated execution snapshot', async () => {
  const { host } = makeHost({
    permissionPolicy: {
      isFullAccess: ({ config }) => config.permissionMode === 'full',
      downgrade: () => ({ config: { permissionMode: 'safe' }, permissionMode: 'safe' }),
    },
  })
  try {
    await initialize(host)
    const sessionId = await createPausedQueue(host, { permissionMode: 'full' })
    const itemId = await enqueue(host, sessionId, 'Elevated')
    const receipt = await remove(host, sessionId, itemId, 'remove')
    const closed = await host.request(connection, 'hx.session.close', {
      sessionId, expectedRevision: host.publicSession(sessionId).revision, idempotencyKey: 'close',
    })
    expect(closed.state).toBe('completed')
    expect(await host.requestPermissionDowngrades({ userId: 'u', mode: 'off' }))
      .toMatchObject({ downgraded: [sessionId] })
    expect(host.store.session(sessionId).config).toEqual({ permissionMode: 'safe' })
    expect(await host.request(connection, 'hx.queue.restore', {
      sessionId, itemId, removeOperationId: receipt,
      expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'undo',
    })).toMatchObject({ state: 'failed', error: { code: 'QUEUE_REMOVAL_UNAVAILABLE' } })
    expect(host.queueSnapshot(sessionId)).toMatchObject({ paused: true, items: [] })
  } finally {
    await host.close()
  }
})
