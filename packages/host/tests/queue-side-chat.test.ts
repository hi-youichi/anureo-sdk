import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { ScriptedHarnessAdapter, type FakeAdapterOptions } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection, type WorkspacePort } from '../src/index'
import { HarnessStore } from '../src/sqlite-bun'

const connection: HostConnection = { id: 'side-chat-test', principal: () => ({ userId: 'u', mode: 'on' }), send: () => {} }
const textInput = (text: string) => [{ type: 'text' as const, text }]
const captured = textInput('Resolved at enqueue')

function fixture(adapterOptions?: FakeAdapterOptions, store = new HarnessStore(':memory:'), workspaces?: WorkspacePort) {
  const adapter = new ScriptedHarnessAdapter(adapterOptions)
  const host = new HarnessHost({
    store,
    runtimes: [{
      id: 'r', adapterId: 'codex', create: () => createClient({ adapter, identity: { adapterId: 'codex', runtimeConfigId: 'r' } }),
      inspectExecution: async () => ({ stopped: true }),
    }],
    projectRoot: () => tmpdir(),
    can: () => true,
    workspaces,
    resolveInput: async ({ input, references }) => references.length ? [...input, ...captured] : input,
  })
  return { host, adapter }
}

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) await Bun.sleep(10)
  expect(predicate()).toBe(true)
}

async function startSource({ host, adapter }: ReturnType<typeof fixture>) {
  expect(await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } }))
    .toMatchObject({ features: expect.arrayContaining(['queue-side-chat-v1']) })
  const created = await host.request(connection, 'hx.session.create', {
    projectId: 'p', runtimeConfigId: 'r', idempotencyKey: 'create', config: { model: 'captured-model' },
  })
  expect(created.state).toBe('completed')
  const sessionId = created.sessionId!
  const previous = await host.request(connection, 'hx.turn.start', {
    sessionId, expectedRevision: host.publicSession(sessionId).revision,
    idempotencyKey: 'previous', input: textInput('Inherited context'),
  })
  expect(previous.state).toBe('completed')
  await until(() => host.publicSession(sessionId).status === 'ready')
  expect(await host.request(connection, 'hx.queue.pause', { sessionId, expectedQueueRevision: 0, idempotencyKey: 'pause' }))
    .toMatchObject({ state: 'completed' })
  const backend = adapter.backends.get(sessionId)!
  await backend.emit({ type: 'turn/started', payload: { turnId: 'active-turn' } })
  await until(() => host.publicSession(sessionId).activeTurnId === 'active-turn')
  return { sessionId, previousTurnId: previous.turnId! }
}

async function enqueue(host: HarnessHost, sessionId: string, text: string) {
  expect(await host.request(connection, 'hx.queue.enqueue', {
    sessionId, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: text,
    input: textInput(text), references: [{ type: 'workspace-file', resourceKey: 'notes.md' }],
    overrides: { model: 'per-turn-model' }, outputSchema: { type: 'object' },
  })).toMatchObject({ state: 'completed' })
  return host.queueSnapshot(sessionId).items.at(-1)!
}

test('moves one captured queue item into a native fork while its source turn keeps running', async () => {
  const f = fixture()
  const { host, adapter } = f
  try {
    const { sessionId, previousTurnId } = await startSource(f)
    const before = await enqueue(host, sessionId, 'Before')
    const moved = await enqueue(host, sessionId, 'Move this message')
    const after = await enqueue(host, sessionId, 'After')
    const params = { sessionId, itemId: moved.id, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'side-chat' }
    const result = await host.request(connection, 'hx.queue.sideChat', params)
    expect(result).toMatchObject({ state: 'completed', turnId: moved.turnId, result: { itemId: moved.id } })
    const sideId = result.sessionId!
    expect(sideId).not.toBe(sessionId)
    expect(await host.request(connection, 'hx.queue.sideChat', params)).toEqual(result)
    expect(await host.request(connection, 'hx.operation.get', { operationId: result.operationId })).toEqual(result)
    expect(host.publicSession(sessionId).activeTurnId).toBe('active-turn')
    expect(host.publicSession(sideId)).toMatchObject({
      parent: { sessionId, boundary: { turnId: previousTurnId, relation: 'through' } },
      cwd: host.publicSession(sessionId).cwd,
    })
    expect(host.queueSnapshot(sessionId).paused).toBe(true)
    expect(host.queueSnapshot(sessionId).items.map(item => item.id)).toEqual([before.id, after.id])
    await until(() => adapter.calls.some(call => call.method === 'input/submit' && call.params.sessionId === sideId))
    expect(adapter.calls.filter(call => call.method === 'input/submit' && call.params.sessionId === sideId))
      .toMatchObject([{ params: { input: [...textInput('Move this message'), ...captured], overrides: { model: 'per-turn-model' }, outputSchema: { type: 'object' } } }])
    // The scripted adapter echoes plain text even when an output schema is provided.
    await until(() => ['completed', 'failed'].includes(host.store.queueItem(sideId, moved.id).state))
    expect(adapter.opened.filter(open => open.mode === 'fork')).toHaveLength(1)
    expect(host.store.queueItem(sideId, moved.id)).toMatchObject({ turnId: moved.turnId, configSnapshot: { model: 'captured-model' } })
    expect(host.transcript(sideId).find(event => event.sessionId === sessionId && event.turnId === previousTurnId)).toBeDefined()
    expect(host.transcript(sideId).find(event => event.sessionId === sessionId && event.turnId === 'active-turn')).toBeUndefined()
  } finally { await host.close() }
})

test('a worktree side chat holds the checkout through staging and releases it after verified archive', async () => {
  const binding = { kind: 'worktree' as const, cwd: tmpdir(), worktreeId: 'wt' }
  let available = true
  const borrowedFrom: string[] = []
  const port: WorkspacePort = {
    allocate: async () => ({ binding, created: false, rollback: async () => {} }),
    get: async () => binding,
    integrate: async () => ({ result: 'noop' }),
    discard: async () => ({ kind: 'project', cwd: tmpdir() }),
    async withSharedWorktree(context, commit) {
      if (!available) throw Object.assign(new Error('WORKTREE_NOT_FOUND'), { code: 'WORKTREE_NOT_FOUND' })
      borrowedFrom.push(context.ownerSessionId)
      commit()
    },
  }
  const store = new HarnessStore(':memory:')
  const f = fixture({ onOpen: async params => {
    if (params.mode === 'fork') expect(store.hasActiveWorktreeSideChats('p', 'wt')).toBe(true)
  } }, store, port)
  const { host } = f
  try {
    expect(await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } }))
      .toMatchObject({ features: expect.arrayContaining(['queue-side-chat-worktree-v1']) })
    const { sessionId } = await startSource(f)
    const item = await enqueue(host, sessionId, 'Use the same worktree')
    const result = await host.request(connection, 'hx.queue.sideChat', {
      sessionId, itemId: item.id, expectedQueueRevision: host.queueSnapshot(sessionId).revision, idempotencyKey: 'borrow',
    })
    expect(result.state).toBe('completed')
    const sideId = result.sessionId!
    expect(host.publicSession(sideId)).toMatchObject({ cwd: host.publicSession(sessionId).cwd, workspace: { kind: 'worktree', worktreeId: 'wt' } })
    expect(host.publicSession(sideId)).not.toHaveProperty('sharedWorktreeOwnerId')
    expect(borrowedFrom).toEqual([sessionId])
    const metadata = (id: string) => ({ sessionId: id, expectedRevision: host.publicSession(id).revision, idempotencyKey: crypto.randomUUID() })
    await expect(host.request(connection, 'hx.workspace.discard', { ...metadata(sessionId), force: true })).rejects.toMatchObject({ code: 'WORKTREE_SIDE_CHAT_IN_USE' })
    await expect(host.request(connection, 'hx.workspace.discard', { ...metadata(sideId), force: true })).rejects.toMatchObject({ code: 'WORKTREE_OWNER_REQUIRED' })
    await until(() => ['completed', 'failed'].includes(store.queueItem(sideId, item.id).state))
    expect(await host.request(connection, 'hx.session.archive', metadata(sideId))).toMatchObject({ state: 'completed' })
    expect(store.hasActiveWorktreeSideChats('p', 'wt')).toBe(false)
    available = false
    expect(await host.request(connection, 'hx.session.restore', metadata(sideId)))
      .toMatchObject({ state: 'failed', error: { code: 'WORKTREE_NOT_FOUND' } })
    expect(host.publicSession(sideId).archived).toBe(true)
    available = true
    expect(await host.request(connection, 'hx.session.restore', metadata(sideId))).toMatchObject({ state: 'completed' })
    expect(store.hasActiveWorktreeSideChats('p', 'wt')).toBe(true)
  } finally { await host.close() }
})

test('a queue change during native fork leaves the source items and receipt intact', async () => {
  let markEntered!: () => void
  let unblock!: () => void
  const entered = new Promise<void>(resolve => { markEntered = resolve })
  const release = new Promise<void>(resolve => { unblock = resolve })
  const f = fixture({ async onOpen(params) { if (params.mode === 'fork') { markEntered(); await release } } })
  const { host, adapter } = f
  try {
    const { sessionId } = await startSource(f)
    const first = await enqueue(host, sessionId, 'First')
    const second = await enqueue(host, sessionId, 'Second')
    const expectedQueueRevision = host.queueSnapshot(sessionId).revision
    const params = { sessionId, itemId: first.id, expectedQueueRevision, idempotencyKey: 'side-chat' }
    const transfer = host.request(connection, 'hx.queue.sideChat', params)
    await entered
    const stagedId = adapter.opened.find(open => open.mode === 'fork')!.binding.sessionId
    expect(host.store.sessions('p').map(session => session.id)).toEqual([sessionId])
    expect(host.store.sessionIdPage('p', false, undefined, 10).ids).toEqual([sessionId])
    await expect(host.request(connection, 'hx.session.get', { sessionId: stagedId })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })
    expect(await host.request(connection, 'hx.queue.reorder', {
      sessionId, expectedQueueRevision, itemIds: [second.id, first.id], idempotencyKey: 'external-reorder',
    })).toMatchObject({ state: 'completed' })
    unblock()
    const result = await transfer
    expect(result).toMatchObject({ state: 'failed', outcomeUnknown: false, error: { code: 'QUEUE_REVISION_CONFLICT' } })
    expect(await host.request(connection, 'hx.operation.get', { operationId: result.operationId })).toEqual(result)
    expect(host.queueSnapshot(sessionId).items.map(item => item.id)).toEqual([second.id, first.id])
    expect(host.store.sessions().map(session => session.id)).toEqual([sessionId])
    expect(() => host.store.session(stagedId)).toThrow('SESSION_NOT_FOUND')
    expect(adapter.calls.filter(call => call.method === 'input/submit')).toHaveLength(1)
  } finally {
    unblock()
    await host.close()
  }
})

test('a failed queue transaction cannot remove a source item or schedule its side chat', async () => {
  let fail = false
  const store = new HarnessStore(':memory:', { beforeCommit() { if (fail) throw new Error('simulated write failure') } })
  const f = fixture(undefined, store)
  const { host, adapter } = f
  try {
    const { sessionId } = await startSource(f)
    const item = await enqueue(host, sessionId, 'Keep me')
    const before = host.queueSnapshot(sessionId)
    fail = true
    const result = await host.request(connection, 'hx.queue.sideChat', {
      sessionId, itemId: item.id, idempotencyKey: 'side-chat', expectedQueueRevision: before.revision,
    })
    expect(result).toMatchObject({ state: 'failed', outcomeUnknown: false })
    expect(host.queueSnapshot(sessionId)).toEqual(before)
    expect(store.sessions().map(session => session.id)).toEqual([sessionId])
    expect(adapter.calls.filter(call => call.method === 'input/submit')).toHaveLength(1)
  } finally { await host.close() }
})
