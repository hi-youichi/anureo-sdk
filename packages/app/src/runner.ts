// Trusted stdio worker. Untrusted source is evaluated only inside a bounded WASM VM.
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import { transform } from 'sucrase'
import { frames } from './protocol'

const engine = await newQuickJSWASMModuleFromVariant(variant)
const vm = engine.newContext()
vm.runtime.setMemoryLimit(64 * 1024 * 1024)
vm.runtime.setMaxStackSize(512 * 1024)
let deadline = 0
vm.runtime.setInterruptHandler(() => Date.now() > deadline)
let output: string[] = []
const send = vm.newFunction('output', arg => {
  if (output.length >= 16 || vm.typeof(arg) !== 'string') throw new Error('APP_LIMIT_EXCEEDED')
  const text = vm.getString(arg)
  if (Buffer.byteLength(text) > 262144) throw new Error('APP_LIMIT_EXCEEDED')
  output.push(text)
})
vm.setProp(vm.global, '__output', send)
send.dispose()

// This entire function executes inside QuickJS. It has no native imports or file handles.
function guest() {
  const globals = globalThis as any
  const emit = globals.__output
  delete globals.__output
  const pending = new Map<string, (message: any) => void>()
  let methods: any
  let seq = 0
  const reply = (data: any) => emit(JSON.stringify({ jsonrpc: '2.0', ...data }))
  globals.__anureoServe = (handlers: any) => {
    if (methods) throw Error()
    methods = handlers
  }
  globals.__dispatch = async (msg: any) => {
    const { id, params, method } = msg
    if (!method) { pending.get(id)?.(msg); return }
    try {
      if (method === 'app/initialize') {
        const names = Object.keys(methods)
        if (names.some(name => typeof methods[name] !== 'function')) throw Error()
        return reply({ id, result: { version: 1, methods: names } })
      }
      if (method !== 'app/call' || !Object.hasOwn(methods, params.method)) throw Error()
      const result = await methods[params.method](params.params, {
        signal: { aborted: false },
        invalidParams: () => Error('APP_INVALID_PARAMS'),
        invalidData: () => Error('APP_INVALID_DATA'),
        inputs: {
          readJson(alias: string) {
            const inputId = 'a:' + ++seq
            return new Promise((resolve, reject) => {
              pending.set(inputId, response => {
                pending.delete(inputId)
                if (response.error) reject(Error('APP_INVALID_DATA'))
                else resolve(response.result)
              })
              reply({ id: inputId, method: 'inputs/readJson', params: { parentId: id, alias } })
            })
          },
        },
      })
      reply({ id, result: result ?? null })
    } catch (error: any) {
      const message = error?.message === 'APP_INVALID_PARAMS' ? 'APP_INVALID_PARAMS' : 'APP_INVALID_DATA'
      reply({ id, error: { code: -32000, message } })
    }
  }
}

function evaluate(code: string) {
  vm.unwrapResult(vm.evalCode(code, 'app.js', { type: 'global' })).dispose()
  while (vm.runtime.hasPendingJob()) {
    if (Date.now() > deadline) throw Error()
    vm.unwrapResult(vm.runtime.executePendingJobs(16))
  }
}

let initialized = false
try {
  for await (const frame of frames(Bun.stdin.stream())) {
    deadline = Date.now() + 2500
    if (!initialized) {
      if (frame.method !== 'app/initialize' || frame.params.version !== 1) throw Error()
      const source: string = frame.params.source
      const header = /^\s*import\s*\{\s*serve\s*\}\s*from\s*(['"])@anureo\/app\1\s*;?/
      if (!header.test(source)) throw Error()
      // Syntax stripping only. Never use host module resolution or run macros from application code.
      const { code } = transform(source.replace(header, ''), { transforms: ['typescript'], disableESTransforms: true })
      evaluate('(' + guest.toString() + ')()')
      evaluate('((serve) => { "use strict";\n' + code + '\n})(globalThis.__anureoServe)')
      delete frame.params.source
      initialized = true
    }
    evaluate('globalThis.__dispatch(JSON.parse(' + JSON.stringify(JSON.stringify(frame)) + '))')
    for (const line of output) await Bun.write(Bun.stdout, line + '\n')
    output = []
  }
} catch {
  process.exitCode = 1
} finally {
  vm.dispose()
}
