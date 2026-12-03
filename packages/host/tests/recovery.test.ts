import {expect, test} from 'bun:test'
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
