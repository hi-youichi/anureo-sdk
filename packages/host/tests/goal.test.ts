import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { FAKE_CAPABILITIES, ScriptedHarnessAdapter } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection } from '../src/index'
import { HarnessStore } from '../src/sqlite-bun'

test('native Goal completion is persisted and unblocks queued input', async () => {
  const revisedGoal = { objective: 'Finish the revised task', status: 'active' }
  const adapter = new ScriptedHarnessAdapter({
    capabilities: { ...FAKE_CAPABILITIES, goal: { actions: ['set', 'clear', 'pause', 'resume'] } },
    async execute(call) {
      if (call.method === 'goal/pause') return { goal: { ...revisedGoal, status: 'paused' }, status: 'cleared' }
      if (call.method === 'goal/resume') return { goal: revisedGoal, status: 'active' }
    },
  })
  const host = new HarnessHost({
    store: new HarnessStore(':memory:'),
    runtimes: [{ id: 'r', adapterId: 'codex', create: () => createClient({ adapter, identity: { adapterId: 'codex', runtimeConfigId: 'r' } }) }],
    projectRoot: () => tmpdir(),
    can: () => true,
  })
  const connection: HostConnection = { id: 'goal-test', principal: () => ({ userId: 'u', mode: 'on' }), send: () => {} }
  try {
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const sessionId = (await host.request(connection, 'hx.session.create', { projectId: 'p', runtimeConfigId: 'r', idempotencyKey: 'create' })).sessionId!
    const goal = { objective: 'Finish the task', status: 'active' }
    const set = await host.request(connection, 'hx.goal.set', { sessionId, expectedRevision: 1, idempotencyKey: 'goal', goal })
    expect(set.state).toBe('completed')
    expect(host.publicSession(sessionId).goal).toEqual({ goal, status: 'active' })
    await host.request(connection, 'hx.queue.enqueue', { sessionId, expectedQueueRevision: 0, idempotencyKey: 'queued', input: [{ type: 'text', text: 'After Goal' }] })
    expect(adapter.calls.some(call => call.method === 'input/submit')).toBe(false)

    const backend = adapter.backends.get(sessionId)!
    await backend.emit({ type: 'turn/started', payload: { turnId: 'first' } })
    const attached = host.publicSession(sessionId)
    await backend.emit({ type: 'session/state', payload: {
      binding: { sessionId, adapterId: attached.adapterId, runtimeConfigId: attached.runtimeConfigId },
      config: {}, capabilities: attached.capabilities ?? {}, capabilityRevision: 1,
      activeTurnIds: ['first'], status: 'running', backgroundTaskCount: 1,
    } })
    for (let attempt = 0; attempt < 100 && host.publicSession(sessionId).activeTurnId !== 'first'; attempt++) await Bun.sleep(10)
    const edit = await host.request(connection, 'hx.goal.set', { sessionId, expectedRevision: host.publicSession(sessionId).revision, idempotencyKey: 'edit-goal', goal: revisedGoal })
    expect(edit.state).toBe('completed')
    expect(host.publicSession(sessionId)).toMatchObject({ activeTurnId: 'first', goal: { goal: revisedGoal, status: 'active' } })
    const pause = await host.request(connection, 'hx.goal.pause', { sessionId, expectedRevision: host.publicSession(sessionId).revision, idempotencyKey: 'pause-goal' })
    expect(pause.state).toBe('completed')
    expect(host.publicSession(sessionId)).toMatchObject({ activeTurnId: 'first', goal: { goal: { status: 'paused' } } })
    const resume = await host.request(connection, 'hx.goal.resume', { sessionId, expectedRevision: host.publicSession(sessionId).revision, idempotencyKey: 'resume-goal' })
    expect(resume.state).toBe('completed')
    expect(host.publicSession(sessionId)).toMatchObject({ activeTurnId: 'first', goal: { goal: revisedGoal, status: 'active' } })
    await backend.emit({ type: 'turn/completed', payload: { turnId: 'first', status: 'completed' } })
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = host.publicSession(sessionId)
      if (current.status === 'ready' && current.backgroundTaskCount === 1) break
      await Bun.sleep(10)
    }
    expect(await host.request(connection, 'hx.session.get', { sessionId }))
      .toMatchObject({ status: 'ready', backgroundTaskCount: 1, goal: { goal: revisedGoal, status: 'active' } })
    expect(adapter.calls.some(call => call.method === 'input/submit')).toBe(false)

    const done = { goal: { ...revisedGoal, status: 'complete' }, status: 'cleared' } as const
    await backend.emit({ type: 'session/goal', payload: done })
    for (let attempt = 0; attempt < 100 && !adapter.calls.some(call => call.method === 'input/submit'); attempt++) await Bun.sleep(10)
    expect(host.publicSession(sessionId).goal).toEqual(done)
    expect(host.transcript(sessionId)).toContainEqual(expect.objectContaining({ event: { type: 'session/goal', payload: done } }))
    expect(adapter.calls.filter(call => call.method === 'input/submit')).toHaveLength(1)
  } finally { await host.close() }
})
