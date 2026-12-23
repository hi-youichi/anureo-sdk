import {expect, test} from 'bun:test'
import {HarnessHost} from '../src/host'
import {HarnessStore} from '../src/sqlite-bun'
import type {SessionRecord} from '../src/store'

function session(id: string, state: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id, projectId: 'project', ownerId: 'owner', adapterId: 'adapter', runtimeConfigId: 'runtime',
    binding: {sessionId: id, adapterId: 'adapter', runtimeConfigId: 'runtime'},
    cwd: '.', config: {}, revision: 1, latestSeq: 0, status: 'recoveryRequired', archived: false,
    ...state,
  }
}

test('a branch at a native-history-only turn can open its transcript without inherited Host events', async () => {
  const store = new HarnessStore(':memory:')
  const host = new HarnessHost({store, runtimes: [], projectRoot: () => '.', can: () => true})
  try {
    store.saveSession(session('source', {bindingGeneration: 2, status: 'closed'}))
    store.indexHistory('source', {items: [{turnId: 'imported', nativeTurnId: 'native', item: {id: 'answer', type: 'agentMessage', text: 'Native history'}}], nextCursor: null})
    const capabilities = {session: {history: true}}
    store.saveSession(session('branch', {capabilities, status: 'closed', parent: {
      sessionId: 'source', bindingGeneration: 2, boundary: {turnId: 'imported', relation: 'through'},
    }}))
    store.saveSession(session('stale-branch', {capabilities, status: 'closed', parent: {
      sessionId: 'source', bindingGeneration: 1, boundary: {turnId: 'imported', relation: 'through'},
    }}))
    expect(host.transcript('branch')).toEqual([])
    expect(() => host.transcript('stale-branch')).toThrow('TURN_NOT_FOUND')
  } finally { await host.close() }
})

test('repeated restarts preserve one observation-end event for both old and newly interrupted turns', () => {
  const store = new HarnessStore(':memory:')
  try {
    store.saveSession(session('old', {activeTurnId: 'old-turn'}))
    // Older Host versions persisted the turn ID in the payload without the envelope scope.
    store.append('old', {type: 'host/turnObservationEnded', payload: {turnId: 'old-turn', nativeExecutionUnknown: true}})
    store.saveSession(session('new', {status: 'running', activeTurnId: 'new-turn'}))
    store.saveSession(session('unassociated', {status: 'running'}))

    store.recover()
    store.recover()

    expect(store.session('old')).toMatchObject({status: 'recoveryRequired', activeTurnId: 'old-turn', latestSeq: 1})
    expect(store.session('new')).toMatchObject({status: 'recoveryRequired', activeTurnId: 'new-turn', latestSeq: 1})
    expect(store.session('unassociated')).toMatchObject({status: 'recoveryRequired', latestSeq: 1})
  } finally {
    store.close()
  }
})

test('a previous prompt completion keeps a newly observed native turn active', () => {
  const store = new HarnessStore(':memory:')
  try {
    store.saveSession(session('session', {status: 'ready'}))
    store.append('session', {type: 'turn/started', payload: {turnId: 'first'}})
    store.append('session', {type: 'turn/started', payload: {turnId: 'native', origin: 'native'}})
    store.append('session', {type: 'turn/completed', payload: {turnId: 'first', status: 'completed'}})
    expect(store.session('session')).toMatchObject({status: 'running', activeTurnId: 'native'})
    store.append('session', {type: 'turn/completed', payload: {turnId: 'native', status: 'completed'}})
    expect(store.session('session').status).toBe('ready')
    expect(store.session('session').activeTurnId).toBeUndefined()
  } finally { store.close() }
})

test('startup releases an idle session only with current owned stop evidence and no uncertain operation', () => {
  const store = new HarnessStore(':memory:')
  try {
    const evidence = {quiescent: true, source: 'owned-runtime-disposed', evidenceRef: 'stopped'}
    store.saveSession(session('stopped'))
    store.recordEvidence('stopped', 1, 'session', evidence)
    store.saveSession(session('old-generation', {bindingGeneration: 2}))
    store.recordEvidence('old-generation', 1, 'session', evidence)
    store.saveSession(session('uncertain'))
    store.recordEvidence('uncertain', 1, 'session', evidence)
    store.beginOperation('op', 'owner', 'hx.turn.start', 'uncertain', 'key', store.digest({}), 'uncertain')
    store.phase('op', 'dispatching')
    store.saveSession(session('active', {activeTurnId: 'turn'}))
    store.recordEvidence('active', 1, 'session', evidence)

    store.recover()
    store.recover()

    expect(store.session('stopped')).toMatchObject({status: 'closed', latestSeq: 1})
    expect(store.session('old-generation').status).toBe('recoveryRequired')
    expect(store.session('uncertain').status).toBe('recoveryRequired')
    expect(store.operation('op')?.value.state).toBe('unknown')
    expect(store.session('active')).toMatchObject({status: 'recoveryRequired', activeTurnId: 'turn'})
  } finally {
    store.close()
  }
})
