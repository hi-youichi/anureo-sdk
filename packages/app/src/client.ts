export interface AppClient {
  ready(): Promise<void>
  call<T = unknown>(method: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<T>
}
export function createClient(): AppClient {
  const client = (globalThis as { visualize?: AppClient }).visualize
  if (!client) throw new Error('APP_RUNTIME_REQUIRED')
  return client
}

// Serialized into the isolated document. Keep all dependencies local to this function.
function connect(nonce: string) {
  const { port1, port2 } = new MessageChannel()
  let seq = 0
  const pending = new Map<number, (response: any) => void>()
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('APP_TIMEOUT')), 10000)
    port1.onmessage = ({ data }) => {
      if (data?.ready === true) { clearTimeout(timer); resolve() }
      else pending.get(data?.id)?.(data)
    }
  })
  const client: AppClient = {
    ready: () => ready,
    async call(method, params = {}, options) {
      await ready
      const signal = options?.signal
      if (signal?.aborted) throw new Error('APP_CANCELLED')
      return new Promise((resolve, reject) => {
        const id = ++seq
        const abort = () => {
          port1.postMessage({ id, cancel: true })
          pending.get(id)?.({ error: 'APP_CANCELLED' })
        }
        const timer = setTimeout(abort, 15000)
        pending.set(id, response => {
          pending.delete(id)
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          if (response.error) reject(new Error(response.error))
          else resolve(response.result)
        })
        signal?.addEventListener('abort', abort, { once: true })
        try { port1.postMessage({ id, method, params }) }
        catch { pending.get(id)?.({ error: 'APP_INVALID_PARAMS' }) }
      })
    },
  }
  Object.defineProperty(window, 'visualize', { value: client })
  parent.postMessage({ type: 'anureo.app.connect', nonce }, '*', [port2])
}

export function clientScript(nonce: string) {
  if (!/^[a-f0-9-]{36}$/.test(nonce)) throw new Error('APP_INVALID_PARAMS')
  return '<script>(' + connect.toString() + ')(' + JSON.stringify(nonce) + ')</script>'
}
