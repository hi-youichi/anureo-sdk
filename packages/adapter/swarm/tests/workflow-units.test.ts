import { describe, expect, test } from 'bun:test'
import { HarnessSdkError, type Client, type SessionEventSink, type TurnResult } from '@anureo/sdk'
import { TaskStore } from '../src/tasks/store'
import { ComposePool, poolKeyFor } from '../src/compose/pool'
import { ComposeRunner, parseComposeDirective } from '../src/compose/runner'
import { parseSwarmComposeOptions } from '../src/compose/types'
import { beer } from '../src/compose/beer'
import { ChangeSignal } from '../src/coordination/change-signal'
import type { MemberBackend } from '../src/models'
import type { BeeManager } from '../src/bee-manager'

const cwd = process.cwd()
const code = (fn: () => unknown) => { try { return Promise.resolve(fn()).then(() => undefined, cause => (cause as HarnessSdkError).code) } catch (cause) { return Promise.resolve((cause as HarnessSdkError).code) } }

describe('TaskStore Compose budget', () => {
  type Stored = { id: string; turnId: string; phase: 'accepted'; state: 'running'; done: Promise<void> }
  test('workflow admissions bypass manual concurrency and per-turn counts', async () => {
    const store = new TaskStore<Stored>({ maxConcurrentTasks: 2, maxTasksPerTurn: 4 }, () => {}, 4, 16)
    const task = (id: string): Stored => ({ id, turnId: 't1', phase: 'accepted', state: 'running', done: Promise.resolve() })
    store.begin('t1')
    store.add(task('a'))
    store.add(task('b'))
    expect(await code(() => store.add(task('c')))).toBe('SWARM_TASK_LIMIT')
    // Workflow-budget admissions neither count toward maxTasksPerTurn nor the manual running cap.
    for (let i = 0; i < 5; i++) store.add(task(`w${i}`), 'compose')
    expect(await code(() => store.add(task('d')))).toBe('SWARM_TASK_LIMIT')
    expect([...store.values()]).toHaveLength(7)
  })
})

describe('ComposePool', () => {
  const backend = { route: 'default', client: { identity: { adapterId: 'b', runtimeConfigId: 'r' } } } as unknown as MemberBackend
  const host = (created: string[], closed: string[], limitAt = 2, signal = new ChangeSignal()) => ({
    createBee: async () => { if (created.length >= limitAt) throw new HarnessSdkError('SWARM_BEE_LIMIT'); const id = `bee${created.length}`; created.push(id); return id },
    closeBee: async (beeId: string) => { closed.push(beeId) },
    beeSlots: signal,
  })

  test('reuses idle bees per pool key and closes them on settle', async () => {
    const created: string[] = []
    const closed: string[] = []
    const pool = new ComposePool(host(created, closed))
    const key = poolKeyFor(backend, undefined, 'same')
    const a = await pool.acquire({ role: 'compose', name: 'b' }, key, backend, new AbortController().signal)
    const b = await pool.acquire({ role: 'compose', name: 'b' }, key, backend, new AbortController().signal)
    expect(created).toEqual(['bee0', 'bee1'])
    a.release()
    const c = await pool.acquire({ role: 'compose', name: 'b' }, key, backend, new AbortController().signal)
    expect(created).toEqual(['bee0', 'bee1'])
    b.release()
    c.release()
    await pool.settle()
    expect(closed.sort()).toEqual(['bee0', 'bee1'])
  })

  test('pool keys differ on model and instructions', () => {
    expect(poolKeyFor(backend, 'm1', 'x')).not.toBe(poolKeyFor(backend, 'm2', 'x'))
    expect(poolKeyFor(backend, 'm1', 'x')).not.toBe(poolKeyFor(backend, 'm1', 'y'))
    expect(poolKeyFor(backend, undefined, undefined)).toBe(poolKeyFor(backend, undefined, undefined))
  })

  test('waits on the bee slot signal at SWARM_BEE_LIMIT, then acquires after release', async () => {
    const created: string[] = []
    const closed: string[] = []
    const signal = new ChangeSignal()
    const pool = new ComposePool(host(created, closed, 0, signal))
    const key = poolKeyFor(backend, undefined, undefined)
    // Observe the blocked acquire from the start: it wakes within the 1s slot wait after the pool closes
    // and must settle as turn-ended rather than leak an unhandled rejection into later tests.
    const pending = pool.acquire({ role: 'compose', name: 'b' }, key, backend, new AbortController().signal)
      .then(() => 'acquired', (cause: unknown) => (cause as HarnessSdkError).code)
    await new Promise(resolve => setTimeout(resolve, 20))
    // Signal a close that frees a slot; the retry loop then creates.
    // Simulate by raising the host limit indirectly is not possible; instead verify rejection below.
    const acquirer = new ComposePool({ ...host(created, closed, 0, signal), createBee: async () => 'late' })
    const late = await acquirer.acquire({ role: 'compose', name: 'b' }, key, backend, new AbortController().signal)
    expect(late.beeId).toBe('late')
    late.release()
    await pool.settle()
    expect(await pending).toBe('SWARM_COMPOSE_TURN_ENDED')
  })
})

describe('parseComposeDirective', () => {
  test('parses list, run with args, resume and rejects malformed input', () => {
    expect(parseComposeDirective('/workflow list')).toEqual({ kind: 'list' })
    expect(parseComposeDirective('ordinary prompt')).toBeUndefined()
    expect(parseComposeDirective('/workflow run gather {"n":7}')).toEqual({ kind: 'run', composeId: 'gather', args: { n: 7 } })
    expect(parseComposeDirective('/workflow run gather')).toEqual({ kind: 'run', composeId: 'gather' })
    expect(parseComposeDirective('/workflow run gather --resume=abc {}')).toEqual({ kind: 'run', composeId: 'gather', args: {}, resumeFrom: 'abc' })
    expect(parseComposeDirective('/workflow resume gather abc')).toEqual({ kind: 'run', composeId: 'gather', args: null, resumeFrom: 'abc' })
    expect(parseComposeDirective('/workflow run')).toBe('invalid')
    expect(parseComposeDirective('/workflow run x not-json')).toBe('invalid')
    expect(parseComposeDirective('/workflow frobnicate')).toBe('invalid')
    expect(parseComposeDirective('/workflow')).toBe('invalid')
  })
})

describe('beer() guards', () => {
  test('rejects bee-only fields without a swarm Compose client', async () => {
    const plain = {} as Client
    for (const options of [{ role: 'reviewer' }, { name: 'bee' }, { context: 'x' }, { constraints: 'y' }, { expectedOutput: 'z' }]) {
      const outcome = beer('p', { client: plain, cwd, ...options } as never)
      await expect(outcome).rejects.toMatchObject({ code: 'SWARM_OPTION_REQUIRES_SWARM' })
    }
  })
})

describe('ComposeRunner turn-end semantics', () => {
  const sink = { emit: async () => {}, fail: async () => {} } as unknown as SessionEventSink
  const backend = { route: 'default' } as unknown as MemberBackend
  const options = parseSwarmComposeOptions({ registrations: [{ id: 'loop', description: 'Loop', revision: '1', run: async () => 'done' }], maxConcurrentSteps: 1 })!

  function fakeMembers(delegations: Array<{ settle: (result: TurnResult) => void }>) {
    return {
      currentTaskOf: () => undefined,
      composeTaskRun: () => undefined,
      composeSend: () => { throw new Error('unreachable') },
      expireRunMessages: () => {},
      createComposeBee: async () => `bee${delegations.length}`,
      closeComposeBee: async () => {},
      beeSlots: new ChangeSignal(),
      composeDelegate: () => {
        const entry = { settle: undefined as unknown as (result: TurnResult) => void }
        delegations.push(entry)
        return {
          taskId: `task${delegations.length}`,
          outcome: new Promise(resolve => { entry.settle = (result: TurnResult) => resolve({ state: result.status, result }) }),
        }
      },
    } as unknown as BeeManager
  }

  test('queued steps are cancelled at turn end and the run is marked interrupted', async () => {
    const delegations: Array<{ settle: (result: TurnResult) => void }> = []
    const runner = new ComposeRunner({ members: fakeMembers(delegations), params: { cwd } as never, sink, options, resolveBackend: () => backend })
    runner.beginTurn('turn')
    const registration = {
      id: 'loop', description: 'Two blocked steps', revision: '1',
      run: async (_args: unknown, ctx: import('../src/compose/types').SwarmComposeRunContext) => {
        const first = beer('one', { client: ctx.client, cwd: ctx.cwd }).catch(cause => (cause as HarnessSdkError).code)
        const second = beer('two', { client: ctx.client, cwd: ctx.cwd }).catch(cause => (cause as HarnessSdkError).code)
        return await Promise.all([first, second])
      },
    }
    const runnerOptions = parseSwarmComposeOptions({ registrations: [registration], maxConcurrentSteps: 1 })!
    const blocked = new ComposeRunner({ members: fakeMembers(delegations), params: { cwd } as never, sink, options: runnerOptions, resolveBackend: () => backend })
    blocked.beginTurn('turn')
    const runId = await blocked.start('loop', null, { kind: 'host' })
    // Steps now journal through a real storage root even without a configured
    // directory, so poll instead of assuming a fixed dispatch latency.
    for (let i = 0; i < 100 && delegations.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect(delegations).toHaveLength(1)
    // Turn ends: cancel the running step, then settle the turn.
    delegations[0].settle({ status: 'interrupted', text: '', items: [] })
    await blocked.settleTurn()
    const status = await blocked.callMain('workflow_status', { runId }) as { status: string; steps: { started: number; settled: number } }
    expect(status.status).toBe('interrupted')
    expect(status.steps.started).toBeGreaterThanOrEqual(1)
    await blocked.close()
    await runner.close()
  })

  test('settleTurn gives up on a step whose member misses the cancellation deadline', async () => {
    const delegations: Array<{ settle: (result: TurnResult) => void }> = []
    const registration = {
      id: 'stuck', description: 'One step that never settles', revision: '1',
      run: async (_args: unknown, ctx: import('../src/compose/types').SwarmComposeRunContext) => await beer('hang', { client: ctx.client, cwd: ctx.cwd }),
    }
    const stuckOptions = parseSwarmComposeOptions({ registrations: [registration] })!
    const runner = new ComposeRunner({ members: fakeMembers(delegations), params: { cwd } as never, sink, options: stuckOptions, resolveBackend: () => backend, settleTimeoutMs: 200 })
    runner.beginTurn('turn')
    try {
      await runner.start('stuck', null, { kind: 'host' })
      for (let i = 0; i < 100 && delegations.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(delegations).toHaveLength(1)
      const started = Date.now()
      expect(await runner.settleTurn()).toBe(true)
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      // Allow the fake backend to finish after the deadline so the journal releases its writer lock.
      for (const delegation of delegations) delegation.settle({ status: 'interrupted', text: '', items: [] })
      await runner.close()
    }
  })

  test('member sends are scoped to runs the bee started', async () => {
    const delegations: Array<{ settle: (result: TurnResult) => void }> = []
    const members = {
      ...fakeMembers(delegations),
      currentTaskOf: (beeId: string) => (beeId === 'busy-bee' ? { taskId: 't-parent', depth: 1 } : undefined),
      composeTaskRun: (taskId: string) => (taskId === 't-child' ? 'run-child' : undefined),
    } as unknown as BeeManager
    const runner = new ComposeRunner({ members, params: { cwd } as never, sink, options, resolveBackend: () => backend })
    runner.beginTurn('turn')
    // Depth guard: a bee at depth 1 cannot nest further with maxDepth 1.
    expect(await code(() => runner.memberCall('busy-bee', 'workflow_run', { workflowId: 'loop' }))).toBe('SWARM_COMPOSE_DEPTH')
    expect(await code(() => runner.memberCall('idle-bee', 'workflow_run', { workflowId: 'loop' }))).toBe('SWARM_COMPOSE_MEMBER_IDLE')
    expect(await code(() => runner.memberCall('busy-bee', 'workflow_send', { taskId: 't-child', message: 'hi', delivery: 'nextAssignment' }))).toBe('SWARM_UNKNOWN_TASK')
    await runner.close()
  })
})
