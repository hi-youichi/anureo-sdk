import { HarnessSdkError } from '@anureo/sdk'
import type { CodexJsonlClient } from './jsonl'
import type { CodexAdapterOptions } from './options'
import {
  initializeSubagentReadClient, openSubagentReadClient, querySubagentHistory,
  subagentReadError, validateSubagentHistory, type CodexSubagentHistoryParams,
} from './subagent-history'
import { readCodexThreads, type CodexThreadListParams } from './threads'

type ChildListParams = Pick<CodexThreadListParams, 'cursor' | 'limit'> & { parentThreadId: string; cwd?: string }
type Connection = {
  client: Promise<CodexJsonlClient>
  ready: Promise<CodexJsonlClient>
  active: number
  idle?: ReturnType<typeof setTimeout>
}

/**
 * Own reusable, read-only connections for one runtime configuration. Each working
 * directory has its own connection. The owner must dispose the reader when the
 * configuration is replaced or the host shuts down.
 */
export function createCodexSubagentReader(
  options: CodexAdapterOptions,
  { idleMs = 60_000, maxConnections = 8 } = {},
) {
  if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 2_147_483_647 ||
    !Number.isSafeInteger(maxConnections) || maxConnections < 1) throw new HarnessSdkError('INVALID_PARAMS')

  const connections = new Map<string | undefined, Connection>()
  const closing = new Set<Promise<void>>()
  let disposal: Promise<void> | undefined

  function release(cwd: string | undefined, connection: Connection): void {
    if (connections.get(cwd) !== connection) return
    connections.delete(cwd)
    clearTimeout(connection.idle)
    const task = connection.client.then(client => client.dispose(), () => {})
    closing.add(task)
    void task.then(() => closing.delete(task), () => {
      closing.delete(task)
      try { options.diagnostic?.('SUBAGENT_READER_CLEANUP_FAILED') } catch { /* diagnostics are advisory */ }
    })
  }

  function connect(cwd: string | undefined): Connection {
    if (closing.size >= maxConnections) throw new HarnessSdkError('BACKPRESSURE_EXCEEDED')
    if (connections.size >= maxConnections) {
      const oldestIdle = [...connections].find(([, connection]) => connection.active === 0)
      if (!oldestIdle) throw new HarnessSdkError('BACKPRESSURE_EXCEEDED')
      release(...oldestIdle)
    }
    const client = Promise.resolve().then(() => {
      if (disposal) throw new HarnessSdkError('RUNTIME_DISPOSED')
      return openSubagentReadClient({ ...options, cwd })
    })
    const connection: Connection = {
      client, active: 0,
      ready: client.then(open => {
        if (disposal) throw new HarnessSdkError('RUNTIME_DISPOSED')
        void open.finished.then(
          () => { release(cwd, connection) },
          () => { release(cwd, connection) },
        )
        return initializeSubagentReadClient(open)
      }),
    }
    return connection
  }

  async function use<T>(cwd: string | undefined, query: (client: CodexJsonlClient) => Promise<T>): Promise<T> {
    if (disposal) throw new HarnessSdkError('RUNTIME_DISPOSED')
    const connection = connections.get(cwd) ?? connect(cwd)
    connections.delete(cwd)
    connections.set(cwd, connection)
    clearTimeout(connection.idle)
    connection.active++
    try {
      const client = await connection.ready.catch(cause => { release(cwd, connection); throw cause })
      if (disposal || connections.get(cwd) !== connection) throw new HarnessSdkError('CONNECTION_CLOSED')
      return await query(client)
    } catch (cause) {
      if (disposal) throw new HarnessSdkError('RUNTIME_DISPOSED')
      if (cause instanceof HarnessSdkError && (cause.code === 'REQUEST_TIMEOUT' || cause.code === 'CONNECTION_CLOSED')) {
        release(cwd, connection)
      }
      throw subagentReadError(cause)
    } finally {
      if (--connection.active === 0 && connections.get(cwd) === connection) {
        connection.idle = setTimeout(() => { release(cwd, connection) }, idleMs)
        connection.idle.unref()
      }
    }
  }

  return {
    /** Page direct children without opening or resuming any threads. */
    async listThreads({ cwd = options.cwd, ...params }: ChildListParams) {
      if (!params.parentThreadId) throw new HarnessSdkError('INVALID_PARAMS')
      return use(cwd, client => readCodexThreads(client, { ...params, cwd }, () => undefined))
    },
    /** Check the spawn edge for every page and read only that child's persisted items. */
    async readHistory({ cwd = options.cwd, ...params }: CodexSubagentHistoryParams & { cwd?: string }) {
      const request = validateSubagentHistory(params)
      return use(cwd, client => querySubagentHistory(client, request, options.maxPageBytes))
    },
    /** Stop admitting work, release current connections and await pending cleanup. */
    dispose(): Promise<void> {
      return disposal ??= Promise.resolve().then(async () => {
        for (const [cwd, connection] of connections) release(cwd, connection)
        const results = await Promise.allSettled(closing)
        const failure = results.find(result => result.status === 'rejected')
        if (failure) throw failure.reason
      })
    },
  }
}
