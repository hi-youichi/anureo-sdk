import { expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import type { HarnessProcess, HarnessProcessOptions } from '@anureo/sdk/process'
import { createCodexSubagentReader } from '../src'

function fixture() {
  const processes: Array<{
    cwd?: string; stdout: PassThrough; disposed: Promise<void>; methods: string[];
  }> = []

  const options = {
    command: 'unused',
    async processFactory({ cwd }: HarnessProcessOptions): Promise<HarnessProcess> {
      const stdout = new PassThrough(), stderr = new PassThrough()
      const disposed = Promise.withResolvers<void>()
      const methods: string[] = []
      processes.push({ cwd, stdout, disposed: disposed.promise, methods })
      return {
        pid: processes.length, owned: true, stdout, stderr,
        exited: disposed.promise.then(() => ({ code: 0, signal: null })),
        async write(chunk) {
          const { method, id, params } = JSON.parse(String(chunk))
          methods.push(method)
          if (id === undefined) return
          const result = method === 'thread/list' ? { data: [{ id: 'child', parentThreadId: 'parent' }] }
            : method === 'thread/read' ? { thread: { id: 'child', parentThreadId: 'parent' } }
            : method === 'thread/items/list' ? {
              data: [{ turnId: 'turn', item: { id: 'answer', type: 'agentMessage', text: cwd } }],
              nextCursor: params.cursor ? null : 'older',
            } : {}
          stdout.write(JSON.stringify({ id, result }) + '\n')
        },
        async closeInput() {},
        async dispose() { stdout.end(); stderr.end(); disposed.resolve() },
      }
    },
  }
  return { options, processes }
}

const page = { cwd: 'project-a', parentThreadId: 'parent', threadId: 'child' }

test('list, concurrent history and pagination share a read-only process within a working directory', async () => {
  const { options, processes } = fixture()
  const reader = createCodexSubagentReader(options)
  try {
    const [list, first] = await Promise.all([reader.listThreads(page), reader.readHistory(page)])
    expect(list.data).toMatchObject([{ id: 'child', parentThreadId: 'parent' }])
    expect(first.history.nextCursor).toBeTruthy()
    const second = await reader.readHistory({ ...page, cursor: first.history.nextCursor! })
    expect(second.history.nextCursor).toBeNull()
    await expect(reader.readHistory({ ...page, parentThreadId: 'wrong' })).rejects.toHaveProperty('code', 'SUBAGENT_RELATION_MISMATCH')
    expect(processes).toHaveLength(1)
    expect(processes[0]!.methods).toEqual([
      'initialize', 'initialized', 'thread/list', 'thread/read', 'thread/items/list',
      'thread/read', 'thread/items/list', 'thread/read',
    ])
    await reader.readHistory({ ...page, cwd: 'project-b' })
    expect(processes.map(process => process.cwd)).toEqual(['project-a', 'project-b'])
  } finally {
    await reader.dispose()
  }
  await Promise.all(processes.map(process => process.disposed))
  await expect(reader.readHistory(page)).rejects.toHaveProperty('code', 'RUNTIME_DISPOSED')
})

test('an exited reader reconnects on the next request and closes idle connections', async () => {
  const { options, processes } = fixture()
  const reader = createCodexSubagentReader(options, { idleMs: 20 })
  async function waitForDisposal(index: number) {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        processes[index]!.disposed,
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Process did not close')), 1_000) }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    await reader.readHistory(page)
    processes[0]!.stdout.end()
    await waitForDisposal(0)
    await reader.readHistory(page)
    expect(processes).toHaveLength(2)
    await waitForDisposal(1)
    await reader.readHistory(page)
    expect(processes).toHaveLength(3)
  } finally {
    await reader.dispose()
  }
})

test('a replacement working directory starts without waiting for the evicted reader to close', async () => {
  const { options, processes } = fixture()
  const releaseOld = Promise.withResolvers<void>()
  const reader = createCodexSubagentReader({
    ...options,
    async processFactory(args) {
      const process = await options.processFactory(args)
      if (args.cwd !== page.cwd) return process
      return { ...process, async dispose() { await releaseOld.promise; await process.dispose() } }
    },
  }, { maxConnections: 1 })
  try {
    await reader.readHistory(page)
    await reader.readHistory({ ...page, cwd: 'project-b' })
    expect(processes.map(process => process.cwd)).toEqual(['project-a', 'project-b'])
  } finally {
    releaseOld.resolve()
    await reader.dispose()
  }
  await processes[0]!.disposed
})

test('shutdown closes a process whose launch has already begun', async () => {
  const { options, processes } = fixture()
  const launchStarted = Promise.withResolvers<void>(), continueLaunch = Promise.withResolvers<void>()
  const reader = createCodexSubagentReader({
    ...options,
    async processFactory(args) {
      launchStarted.resolve()
      await continueLaunch.promise
      return options.processFactory(args)
    },
  })
  const result = reader.readHistory(page).catch(cause => cause)
  await launchStarted.promise
  const closing = reader.dispose()
  continueLaunch.resolve()
  await closing
  expect(await result).toHaveProperty('code', 'RUNTIME_DISPOSED')
  expect(processes).toHaveLength(1)
  await processes[0]!.disposed
})
