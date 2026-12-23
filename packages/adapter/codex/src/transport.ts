import { createWebSocketTransport } from '@anureo/adapter-ahp'
import { HarnessSdkError } from '@anureo/sdk'
import { spawnHarnessProcess, type HarnessProcess, type ProcessExit } from '@anureo/sdk/process'
import type { CodexAdapterOptions } from './options'
import { openCodexUnixTransport } from './unix-transport'

export const supportsCodexAppServerUrl = true

export function openCodexTransport(options: CodexAdapterOptions, cwd = options.cwd): Promise<HarnessProcess> {
  if (options.appServerUrl?.startsWith('unix://')) return openCodexUnixTransport(options.appServerUrl, options)
  if (options.appServerUrl) return connectCodexSocket(options.appServerUrl, options)
  return (options.processFactory ?? spawnHarnessProcess)({
    command: options.command, args: options.args ?? ['app-server'], cwd, env: options.env,
  })
}

/** Adapt locally managed app-server WebSocket messages to the JSONL reader. */
async function connectCodexSocket(url: string, options: CodexAdapterOptions): Promise<HarnessProcess> {
  const endpoint = URL.parse(url)
  if (!endpoint || endpoint.protocol !== 'ws:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new HarnessSdkError('INVALID_PARAMS', 'Codex app-server requires a loopback WebSocket URL')
  }
  const maxFrameBytes = options.maxFrameBytes ?? 64 * 1024 * 1024
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<ProcessExit>()
  let transport: Awaited<ReturnType<typeof createWebSocketTransport>>
  try {
    transport = await createWebSocketTransport(url, {
      timeoutMs: options.timeoutMs ?? 10_000,
      maxFrameBytes,
      maxBufferedBytes: Math.max(16 * 1024 * 1024, maxFrameBytes),
      factory(address) {
        const socket = new WebSocket(address)
        socket.addEventListener('close', event => resolveExit({ code: event.wasClean ? 0 : 1, signal: null }), { once: true })
        return socket
      },
    })
  } catch (cause) {
    if (cause instanceof HarnessSdkError && cause.code === 'INVALID_PARAMS') throw cause
    throw new HarnessSdkError('HARNESS_UNAVAILABLE', 'Could not connect to the Codex app-server socket')
  }
  return {
    pid: 0,
    owned: false,
    stdout: {
      async *[Symbol.asyncIterator]() {
        for await (const frame of transport.messages) yield Buffer.from(frame + '\n')
      },
    },
    stderr: { async *[Symbol.asyncIterator]() {} },
    exited,
    write: chunk => {
      const frame = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return transport.send(frame.trimEnd())
    },
    closeInput: transport.close,
    dispose: transport.close,
  }
}
