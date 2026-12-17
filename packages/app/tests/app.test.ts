import { test, expect } from 'bun:test'
import { openApp, parseManifest } from '../src/host'
import { frames, maxFrame } from '../src/protocol'

const manifest = JSON.stringify({
  schemaVersion: 1, name: 'sales', entry: 'index.html', methods: ['total'],
  server: { runtime: 'quickjs', entry: 'server.ts' },
  inputs: { sales: { kind: 'json', path: 'data/public/sales.json' } },
})
const source = `import { serve } from '@anureo/app'
serve({ async total({ region }: { region: string }, ctx) {
  if (region === 'globals') return ['Bun','process','fetch','require'].map(key => typeof globalThis[key])
  if (region === 'loop') while (true) {}
  const rows = await ctx.inputs.readJson('sales')
  return rows.filter(row => row.region === region).reduce((v, row) => v + row.amount, 0)
}})`
const launch = { manifest, source, bun: process.execPath, onExit() {}, async readInput() { return [] } }

test('real child reads fresh inputs inside QuickJS, without host globals', async () => {
  const rows = [{ region: '東京', amount: 1200 }, { region: '大阪', amount: 800 }]
  const app = await openApp({ ...launch, async readInput() { return rows } })
  try {
    expect(await app.call('total', { region: 'globals' })).toEqual(Array(4).fill('undefined'))
    const totals = await Promise.all(rows.map(row => app.call('total', { region: row.region })))
    expect(totals).toEqual([1200, 800])
    rows.push({ region: '東京', amount: 300 })
    expect(await app.call('total', { region: '東京' })).toBe(1500)
    await expect(app.call('other', {})).rejects.toThrow('APP_INVALID_PARAMS')
  } finally { await app.close() }
  await expect(app.call('total', {})).rejects.toThrow('APP_INSTANCE_CLOSED')
})
test('bad declarations and mismatched method sets fail closed', async () => {
  expect(() => parseManifest(manifest.replace('public', '..'))).toThrow()
  await expect(openApp({ ...launch, manifest: manifest.replace('total', 'foo') })).rejects.toThrow()
})
test('cancellation terminates the guest', async () => {
  const app = await openApp(launch)
  const controller = new AbortController()
  const call = app.call('total', { region: 'loop' }, controller.signal)
  controller.abort()
  await expect(call).rejects.toThrow('APP_CANCELLED')
  await app.close()
})

test('unknown input aliases never reach the host', async () => {
  let reads = 0
  const app = await openApp({ ...launch, source: source.replace("readJson('sales')", "readJson('unknown')"),
    async readInput() { reads++; return [] } })
  try {
    const failure = await app.call('total', {}).catch(error => error.message)
    expect(failure).toBe('APP_PROTOCOL_MISMATCH')
    expect(reads).toBe(0)
  } finally { await app.close() }
})

test('interrupts a busy guest even without explicit cancellation', async () => {
  const app = await openApp(launch)
  try {
    const failure = await app.call('total', { region: 'loop' }).catch(error => error.message)
    expect(failure).toBe('APP_PROCESS_EXITED')
  }
  finally { await app.close() }
}, 15000)

test('framing supports split UTF-8 and rejects oversize or incomplete lines', async () => {
  const read = async (bytes: Uint8Array) => {
    const stream = new ReadableStream<Uint8Array>({ start(c) {
      c.enqueue(bytes.slice(0, 24))
      c.enqueue(bytes.slice(24))
      c.close()
    } })
    const result = []
    for await (const part of frames(stream)) result.push(part.id)
    return result
  }
  const row = '{"jsonrpc":"2.0","id":"東京"}\n'
  expect(await read(new TextEncoder().encode(row + row))).toEqual(['東京', '東京'])
  await expect(read(new TextEncoder().encode(row.trim()))).rejects.toThrow()
  await expect(read(new Uint8Array(maxFrame + 1))).rejects.toThrow('APP_LIMIT_EXCEEDED')
})
