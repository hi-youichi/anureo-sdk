import { isAbsolute, join } from 'node:path'
import { frames, maxFrame, parseManifest, version } from './protocol'
export { clientScript } from './client'
export { parseManifest } from './protocol'

export const runtimeVersion = 'quickjs-1.0'
export type Launch = {
  bun: string
  manifest: string
  source: string
  readInput(alias: string): Promise<unknown>
  onExit(): void
}
type Pending = {
  finish(error: string | undefined, value?: unknown): void
  read: boolean
}

export async function openApp(options: Launch) {
  const manifest = parseManifest(options.manifest)
  if (!isAbsolute(options.bun) || Buffer.byteLength(options.source) > 256 * 1024)
    throw new Error('APP_INVALID_PARAMS')
  const child = Bun.spawn([options.bun, '--no-install', join(import.meta.dir, import.meta.path.endsWith('.ts') ? 'runner.ts' : 'runner.js')], {
    cwd: import.meta.dir, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  })
  const pending = new Map<string, Pending>()
  let seq = 0, closed = false, lastInput = 0
  let writing = Promise.resolve()
  function stop(reason = 'APP_INSTANCE_CLOSED') {
    if (!closed) {
      closed = true
      for (const task of pending.values()) task.finish(reason)
      try { child.kill(9) } catch { /* already exited */ }
      options.onExit()
    }
    return child.exited.then(() => {})
  }
  function post(data: object) {
    writing = writing.then(async () => {
      if (closed) return
      const line = JSON.stringify({ jsonrpc: '2.0', ...data })
      if (Buffer.byteLength(line) > maxFrame) throw Error()
      child.stdin.write(line + '\n')
      await child.stdin.flush()
    }).catch(() => { void stop('APP_PROTOCOL_MISMATCH') })
  }
  async function input(id: string, alias: string, parent: Pending) {
    try {
      const result = await options.readInput(alias)
      if (!closed && parent.read) post({ id, result })
    } catch {
      if (!closed && parent.read) post({ id, error: { code: -32000, message: 'APP_INVALID_DATA' } })
    }
  }
  async function receive() {
    try {
      for await (const frame of frames(child.stdout)) {
        if (closed) return
        if (frame.method !== undefined) {
          const parent = pending.get(frame.params?.parentId)
          const alias = frame.params?.alias
          if (frame.method !== 'inputs/readJson' || !parent || parent.read ||
            frame.id !== 'a:' + ++lastInput || typeof alias !== 'string' || !Object.hasOwn(manifest.inputs, alias))
            return stop('APP_PROTOCOL_MISMATCH')
          parent.read = true
          void input(frame.id, alias, parent)
          continue
        }
        const task = pending.get(frame.id)
        if (!task || ('error' in frame) === ('result' in frame)) return stop('APP_PROTOCOL_MISMATCH')
        if ('error' in frame) task.finish(frame.error?.message === 'APP_INVALID_PARAMS' ? 'APP_INVALID_PARAMS' : 'APP_INVALID_DATA')
        else task.finish(undefined, frame.result)
      }
      await stop('APP_PROCESS_EXITED')
    } catch { await stop('APP_PROTOCOL_MISMATCH') }
  }
  void receive()
  function request(method: string, params: unknown, signal?: AbortSignal) {
    return new Promise<unknown>((resolve, reject) => {
      if (closed) throw new Error('APP_INSTANCE_CLOSED')
      if (signal?.aborted) throw new Error('APP_CANCELLED')
      if (pending.size >= 4) throw new Error('APP_BUSY')
      const id = 'h:' + ++seq
      const abort = () => { void stop('APP_CANCELLED') }
      const timer = setTimeout(() => { void stop('APP_TIMEOUT') }, 10000)
      const task: Pending = {
        read: method === 'app/initialize',
        finish(error, value) {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          pending.delete(id)
          task.read = false
          if (error) reject(new Error(error))
          else resolve(value)
        },
      }
      pending.set(id, task)
      signal?.addEventListener('abort', abort, { once: true })
      post({ id, method, params })
    })
  }
  try {
    const info = await request('app/initialize', { version, source: options.source }) as any
    if (info?.version !== version || !Array.isArray(info.methods) ||
      JSON.stringify(info.methods.sort()) !== JSON.stringify([...manifest.methods].sort())) throw Error()
  } catch {
    await stop()
    throw new Error('APP_PROTOCOL_MISMATCH')
  }
  return {
    async call(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
      if (!manifest.methods.includes(method) || !params || typeof params !== 'object' || Array.isArray(params) ||
        Buffer.byteLength(JSON.stringify(params)) > 65536) throw new Error('APP_INVALID_PARAMS')
      return request('app/call', { method, params }, signal)
    },
    close: () => stop(),
  }
}
