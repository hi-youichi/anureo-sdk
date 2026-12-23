import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { BoundedEventQueue, type HarnessProcess, type ProcessExit } from '@anureo/sdk'
import websocket from 'websocket-driver'
import { CodexJsonlClient } from '../src/jsonl'
import { openCodexTransport } from '../src/transport'

test.each(['', resolve('socket directory', 'codex.sock')])('uses the native Unix socket proxy and exchanges Codex RPC frames (%s)', async socketPath => {
  const server = websocket.server()
  const output = new BoundedEventQueue<Buffer>({}, chunk => chunk.byteLength)
  const exited = Promise.withResolvers<ProcessExit>()
  let disposals = 0
  server.on('connect', () => server.start())
  server.io.on('data', (data: Buffer) => output.push(data))
  server.on('message', ({ data }: { data: string }) => {
    const request = JSON.parse(data) as { id: number; method: string }
    server.text(JSON.stringify({ id: request.id, result: { method: request.method } }))
  })
  const proxy: HarnessProcess = {
    pid: 42, owned: true, stdout: output, stderr: { async *[Symbol.asyncIterator]() {} }, exited: exited.promise,
    async write(data) { server.parse(Buffer.from(data)) },
    async closeInput() { output.end() },
    async dispose() { disposals++; output.end(); exited.resolve({ code: 0, signal: null }) },
  }
  const transport = await openCodexTransport({
    command: 'codex', appServerUrl: `unix://${socketPath}`,
    async processFactory(options) {
      expect(options.args).toEqual(['app-server', 'proxy', ...(socketPath ? ['--sock', socketPath] : [])])
      return proxy
    },
  })
  expect(transport.owned).toBe(false)
  const client = new CodexJsonlClient(transport, {
    notification: async () => {}, request: async () => {}, failure: async () => {},
  })
  try {
    expect(await client.request('initialize')).toEqual({ method: 'initialize' })
    expect(await client.request('model/list')).toEqual({ method: 'model/list' })
  } finally {
    await client.dispose()
    await client.finished
  }
  expect(disposals).toBe(1)
})

test('releases the Unix proxy when it exits before the WebSocket handshake', async () => {
  let disposals = 0
  const proxy: HarnessProcess = {
    pid: 42, owned: true, stdout: { async *[Symbol.asyncIterator]() {} }, stderr: { async *[Symbol.asyncIterator]() {} },
    exited: Promise.resolve({ code: 1, signal: null }),
    async write() {}, async closeInput() {}, async dispose() { disposals++ },
  }
  await expect(openCodexTransport({ command: 'codex', appServerUrl: 'unix://', processFactory: async () => proxy }))
    .rejects.toHaveProperty('code', 'HARNESS_UNAVAILABLE')
  expect(disposals).toBe(1)
})
