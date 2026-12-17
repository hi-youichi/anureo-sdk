export const version = 1
export const maxFrame = 2 * 1024 * 1024
export const validName = (name: string) => /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(name)
export interface Manifest {
  schemaVersion: 1
  name: string
  entry: 'index.html'
  server: { runtime: 'quickjs'; entry: 'server.ts' }
  methods: string[]
  inputs: Record<string, { kind: 'json'; path: string }>
}

export function parseManifest(text: string): Manifest {
  const m = JSON.parse(text)
  const keys = (v: unknown, expected: string) =>
    v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === expected
  if (!keys(m, 'entry,inputs,methods,name,schemaVersion,server') || m.schemaVersion !== version ||
    m.entry !== 'index.html' || typeof m.name !== 'string' || !validName(m.name) ||
    !keys(m.server, 'entry,runtime') || m.server.runtime !== 'quickjs' || m.server.entry !== 'server.ts' ||
    !Array.isArray(m.methods) || !m.methods.length || m.methods.length > 32 ||
    !m.methods.every((s: unknown) => typeof s === 'string' && validName(s)) ||
    new Set(m.methods).size !== m.methods.length ||
    !m.inputs || typeof m.inputs !== 'object' || Array.isArray(m.inputs) || Object.keys(m.inputs).length > 8)
    throw new Error('APP_INVALID_MANIFEST')
  for (const [name, input] of Object.entries(m.inputs as Manifest['inputs'])) {
    if (!validName(name) || !keys(input, 'kind,path') || input.kind !== 'json' ||
      typeof input.path !== 'string' || !/^data\/public\/[a-z0-9][a-z0-9-]{0,63}\.json$/.test(input.path))
      throw new Error('APP_INVALID_MANIFEST')
  }
  return m
}

// Returning from a protocol error must not await cancellation of a live child's stdout.
// The host owns termination and needs control back before the pipe can reach EOF.
async function* chunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally { reader.releaseLock() }
}

export async function* frames(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let partial = '', bytes = 0
  for await (const chunk of chunks(stream)) {
    let start = 0
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start)
      const end = lf < 0 ? chunk.length : lf
      bytes += end - start
      if (bytes > maxFrame) throw new Error('APP_LIMIT_EXCEEDED')
      partial += decoder.decode(chunk.subarray(start, end), { stream: lf < 0 })
      if (lf < 0) break
      const frame = JSON.parse(partial)
      if (frame?.jsonrpc !== '2.0' || typeof frame.id !== 'string') throw new Error('APP_PROTOCOL_MISMATCH')
      yield frame
      start = end + 1
      partial = ''
      bytes = 0
    }
  }
  if (bytes) throw new Error('APP_PROTOCOL_MISMATCH')
}
