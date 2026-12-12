import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { ScriptedHarnessAdapter } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection } from '../src/index'
import { HarnessStore } from '../src/sqlite-bun'

test('Host persists the attached Hermes model route before the first live event', async () => {
  const created = 'hermes-model:qwen:shared'
  const restored = 'hermes-model:zai:shared'
  const adapter = new ScriptedHarnessAdapter({
    async onOpen({ binding, mode }) {
      const backend = adapter.backends.get(binding.sessionId)!
      backend.state = { ...backend.state, model: 'shared', config: { model: mode === 'resume' ? restored : created } }
    },
  })
  const store = new HarnessStore(':memory:')
  const host = new HarnessHost({
    store,
    projectRoot: () => tmpdir(),
    can: () => true,
    runtimes: [{ id: 'h', adapterId: 'hermes', create: () => createClient({ adapter, identity: { adapterId: 'hermes', runtimeConfigId: 'h' } }) }],
  })
  const connection: HostConnection = { id: 'host-model-test', principal: () => ({ userId: 'u', mode: 'off' }), send: () => {} }
  try {
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const operation = await host.request(connection, 'hx.session.create', { projectId: 'p', runtimeConfigId: 'h', model: created, idempotencyKey: 'create' })
    expect(operation.state).toBe('completed')
    const sessionId = operation.sessionId!
    expect(host.publicSession(sessionId)).toMatchObject({ model: 'shared', config: { model: created } })

    const closed = await host.request(connection, 'hx.session.close', { sessionId, expectedRevision: store.session(sessionId).revision, idempotencyKey: 'close' })
    expect(closed.state).toBe('completed')
    const opened = await host.request(connection, 'hx.session.open', { sessionId, expectedRevision: store.session(sessionId).revision, idempotencyKey: 'open' })
    expect(opened.state).toBe('completed')
    expect(host.publicSession(sessionId)).toMatchObject({ model: 'shared', config: { model: restored } })
  } finally {
    await host.close()
  }
})
