/// <reference path="./websocket-driver.d.ts" />

import { isAbsolute } from 'node:path'
import { BoundedEventQueue, HarnessSdkError } from '@anureo/sdk'
import { spawnHarnessProcess, type HarnessProcess } from '@anureo/sdk/process'
import websocket from 'websocket-driver'
import type { CodexAdapterOptions } from './options'

/** Codex's proxy bridges its local Unix socket on every supported platform, including Windows. */
export async function openCodexUnixTransport(url: string, options: CodexAdapterOptions): Promise<HarnessProcess> {
  const socketPath = url.slice('unix://'.length)
  if (socketPath && (!isAbsolute(socketPath) || socketPath.includes('\0'))) {
    throw new HarnessSdkError('INVALID_PARAMS', 'Codex app-server socket path must be absolute')
  }

  const maxFrameBytes = options.maxFrameBytes ?? 64 * 1024 * 1024
  const maxBufferedBytes = Math.max(16 * 1024 * 1024, maxFrameBytes + 16)
  const messages = new BoundedEventQueue<Buffer>({ maxFrameBytes: maxFrameBytes + 1, maxBytes: maxBufferedBytes }, data => data.byteLength)
  const driver = websocket.client('ws://localhost/', { maxLength: maxFrameBytes })
  const proxy = await (options.processFactory ?? spawnHarnessProcess)({
    command: options.command,
    args: ['app-server', 'proxy', ...(socketPath ? ['--sock', socketPath] : [])],
    cwd: options.cwd,
    env: options.env,
  })
  const opened = Promise.withResolvers<void>()
  let connected = false
  let cleanup: Promise<void> | undefined
  let pendingBytes = 0
  let writeTail = Promise.resolve()

  function stop(cause?: HarnessSdkError): Promise<void> {
    messages.end(cause)
    return cleanup ??= proxy.dispose()
  }

  function fail(cause: HarnessSdkError): void {
    opened.reject(cause)
    void stop(cause).catch(() => {})
  }

  const disconnected = () => fail(new HarnessSdkError('CONNECTION_CLOSED', 'Codex app-server connection closed', false, true))
  driver.on('open', () => { connected = true; opened.resolve() })
  driver.on('error', () => fail(new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Codex app-server WebSocket stream', false, true)))
  driver.on('close', disconnected)
  driver.on('message', ({ data }: { data: unknown }) => {
    try {
      if (typeof data !== 'string') throw new HarnessSdkError('PROTOCOL_ERROR', 'Codex sent a binary frame', false, true)
      messages.push(Buffer.from(data + '\n'))
    } catch (cause) {
      fail(cause instanceof HarnessSdkError ? cause : new HarnessSdkError('PROTOCOL_ERROR'))
    }
  })
  driver.io.on('data', (data: Buffer) => {
    if (cleanup) return
    if (pendingBytes + data.byteLength > maxBufferedBytes) {
      fail(new HarnessSdkError('BACKPRESSURE_EXCEEDED', 'Codex app-server proxy write buffer is full', false, true))
      return
    }
    pendingBytes += data.byteLength
    writeTail = writeTail.then(() => proxy.write(data)).finally(() => { pendingBytes -= data.byteLength })
    void writeTail.catch(disconnected)
  })

  const deadline = setTimeout(() => fail(new HarnessSdkError('REQUEST_TIMEOUT', 'Codex app-server proxy handshake timed out')), options.timeoutMs ?? 10_000)
  void (async () => {
    let handshakeBytes = 0
    for await (const data of proxy.stdout) {
      if (cleanup) return
      driver.parse(Buffer.isBuffer(data) ? data : Buffer.from(data))
      if (!connected && (handshakeBytes += data.byteLength) > 64 * 1024) {
        fail(new HarnessSdkError('PROTOCOL_ERROR', 'Codex app-server handshake exceeds the header limit'))
        return
      }
    }
    disconnected()
  })().catch(disconnected)
  void (async () => {
    for await (const data of proxy.stderr) if (data.byteLength > 0) options.diagnostic?.('CODEX_STDERR')
  })().catch(() => {})

  try {
    driver.start()
    await opened.promise
    if (cleanup) throw new HarnessSdkError('CONNECTION_CLOSED')
  } catch {
    await stop().catch(() => {})
    throw new HarnessSdkError('HARNESS_UNAVAILABLE', 'Could not connect to the Codex app-server Unix socket')
  } finally {
    clearTimeout(deadline)
  }

  return {
    pid: proxy.pid,
    owned: false,
    stdout: messages,
    stderr: { async *[Symbol.asyncIterator]() {} },
    exited: proxy.exited,
    async write(chunk) {
      const frame = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (cleanup || !driver.text(frame.trimEnd())) throw new HarnessSdkError('CONNECTION_CLOSED')
      await writeTail
      if (cleanup) throw new HarnessSdkError('CONNECTION_CLOSED')
    },
    closeInput: () => stop(),
    dispose: () => stop(),
  }
}
