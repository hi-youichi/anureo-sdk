# @anureo/app

Run a TypeScript query handler in a QuickJS WebAssembly guest. A Bun host owns the child process. Each call can read one named public JSON input. This experimental package is for public demonstration data.

## Write an app

Install with `bun add @anureo/app` using Bun 1.4.2 or later. Copy the contents of `node_modules/@anureo/app/dist/example` to an empty app workspace. The HTML, manifest and handler live in `work/visualizations/sales`. The input lives in `data/public/sales.json`. The handler starts with the named import shown below. The guest loader binds `serve` in the isolated realm.

```ts
import { serve } from '@anureo/app'

serve({
  async 'sales.total'({ region }, ctx) {
    const rows = await ctx.inputs.readJson('sales')
    if (!Array.isArray(rows)) throw ctx.invalidData('sales')
    const total = rows.filter(row => row.region === region).reduce((sum, row) => sum + row.amount, 0)
    return { region, total }
  }
})
```

The method names must match the manifest. Use JSON arguments and return values. Validate input shape in the handler. `ctx.invalidParams` and `ctx.invalidData` create errors that can cross the boundary without application stack traces. Other imports, host globals, network calls and timers are unavailable.

## Call from a page

The host injects `window.visualize` only in a running document. Bundled pages may use `createClient()` from `@anureo/app/client` to access it. Keep a static preview for environments without the bridge.

```html
<output>Run to see the result</output>
<script type="module">
  if (window.visualize) {
    await visualize.ready()
    const result = await visualize.call('sales.total', { region: 'Tokyo' })
    document.querySelector('output').textContent = JSON.stringify(result)
  }
</script>
```

## Host integration

Install the package and its dependencies in a trusted host project outside app workspaces. Keep the two files `dist/host.js` and `dist/runner.js` together. The host supplies identity checks, authorization, immutable snapshots and bounded reads. Run this example with Bun from the host project root using the included public sample.

```ts
import { openApp } from '@anureo/app/host'

const root = 'node_modules/@anureo/app/dist/example'
const dir = root + '/work/visualizations/sales'
const app = await openApp({
  bun: process.execPath,
  manifest: await Bun.file(dir + '/app.json').text(),
  source: await Bun.file(dir + '/server.ts').text(),
  async readInput(alias) {
    if (alias !== 'sales') throw Error('APP_PERMISSION_DENIED')
    return Bun.file(root + '/data/public/sales.json').json()
  },
  onExit() {},
})
try {
  console.log(await app.call('sales.total', { region: 'Tokyo' }))
} finally {
  await app.close()
}
```

`openApp` resolves after the version and methods handshake. Keep the instance for repeat calls. `close()` waits for child exit and is safe to repeat. The initial cancellation policy closes the whole instance, including sibling calls. A call times out after 10 seconds. The guest has a 64 MiB heap budget and a 2.5 second compute deadline per input frame. These limits do not cap the OS process's total memory.

The host can inline `clientScript(nonce)` from `@anureo/app/host` using a fresh UUID. Accept one `anureo.app.connect` message from the intended frame and nonce. Bind its transferred port to one authorized instance, respond with `{ ready: true }`, then handle `{ id, method, params }` and `{ id, cancel: true }`. Reply with `{ id, result }` or `{ id, error }`. Destroy the port and close the instance on navigation, disconnect or revocation.

## Code structure

- [src/index.ts](src/index.ts) defines handler registration and context types.
- [src/protocol.ts](src/protocol.ts) exposes `@anureo/app/protocol` for manifest validation and bounded JSON-RPC framing.
- [src/client.ts](src/client.ts) connects the browser page to its host.
- [src/host.ts](src/host.ts) implements the Bun host and owns the child. [src/runner.ts](src/runner.ts) strips TypeScript syntax and evaluates the handler inside QuickJS.
- [tests](tests) exercises the protocol and real child processes with `bun test tests`.
