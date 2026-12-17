export interface AppContext {
  inputs: { readJson(alias: string, options?: { signal?: Pick<AbortSignal, 'aborted'> }): Promise<unknown> }
  signal: Pick<AbortSignal, 'aborted'>
  invalidParams(field: string): Error
  invalidData(alias: string): Error
}
export type Methods = Record<string, (params: Record<string, unknown>, ctx: AppContext) => unknown>

// The guest loader supplies the same registration hook inside the isolated realm.
export function serve(methods: Methods): void {
  const register = (globalThis as { __anureoServe?: (handlers: Methods) => void }).__anureoServe
  if (!register) throw new Error('APP_RUNTIME_REQUIRED')
  register(methods)
}
