import { createDslHost, compileWorkflow, runWorkflow, type WorkflowRun } from '@anureo/compose/dsl'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient, HarnessSdkError } from '@anureo/sdk'
import { z } from 'zod'

const source = await Bun.file(new URL('./review.workflow', import.meta.url)).text()

const client = await createClient({
  adapter: createScriptedAdapter(), identity: { adapterId: 'scripted', runtimeConfigId: 'workflow-dsl' },
})

try {
  const host = createDslHost({
    types: [
      { id: 'Path@1', schema: z.string().min(1) },
      { id: 'Document@1', schema: z.strictObject({ text: z.string() }) },
      { id: 'ReviewFindings@1', schema: z.strictObject({ issues: z.array(z.string()) }) },
    ],
    actions: [
      {
        id: 'readDocument@1', kind: 'code',
        inputs: [{ id: 'path', type: 'Path@1', required: true }],
        outputs: [{ id: 'document', type: 'Document@1' }],
        invoke: ({ path }) => ({ document: { text: `# ${path}\nTODO: Add a summary.` } }),
      },
      {
        id: 'reviewDocument@1', kind: 'agent',
        inputs: [{ id: 'document', type: 'Document@1', required: true }],
        outputs: [{ id: 'findings', type: 'ReviewFindings@1' }],
        // The scripted adapter echoes the prompt as the structured agent result.
        prompt: ({ document }) => {
          const { text } = document as { text: string }
          return JSON.stringify({ findings: { issues: [`${text.split('\n')[0]!.slice(2)} needs a summary.`] } })
        },
        options: () => ({ client, cwd: process.cwd() }),
      },
    ],
  })
  const compiled = compileWorkflow(source, host.catalog)
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
  const { workflow } = compiled
  const start = (input: unknown) => runWorkflow(workflow, input, host, { maxConcurrency: 2 })

  if (process.argv[2] === '--ui') {
    const preview = Bun.file(new URL('./workflow-dsl-preview.html', import.meta.url))
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0, maxRequestBodySize: 64 * 1024,
      async fetch(request) {
        const { pathname } = new URL(request.url)
        if (request.method === 'GET' && pathname === '/') return new Response(preview)
        if (request.method === 'GET' && pathname === '/workflow') return Response.json({ source, plan: workflow.plan })
        if (request.method !== 'POST' || pathname !== '/run') return new Response('Not found', { status: 404 })
        if (!request.headers.get('content-type')?.startsWith('application/json')) {
          return Response.json({ message: 'Send workflow parameters as JSON.' }, { status: 415 })
        }
        try { return streamRun(start(await request.json())) }
        catch (cause) {
          const message = cause instanceof HarnessSdkError ? cause.message : 'Invalid workflow input.'
          return Response.json({ message }, { status: 400 })
        }
      },
    })
    console.log(`Workflow preview at ${server.url}`)
    await new Promise<void>(resolve => { process.once('SIGINT', () => resolve()) })
    await server.stop(true)
  } else {
    const run = start({ path: process.argv[2] ?? 'intro.md' })
    console.log(JSON.stringify({ plan: workflow.plan }))
    run.subscribe(event => console.log(JSON.stringify(event)))
    console.log(JSON.stringify(await run.result))
  }
} finally {
  await client.dispose()
}

function streamRun(run: WorkflowRun): Response {
  const encoder = new TextEncoder()
  let unsubscribe: () => void
  let disconnected = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (message: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`))
      unsubscribe = run.subscribe(event => send({ kind: 'event', event }))
      send({ kind: 'snapshot', snapshot: run.snapshot() })
      void run.result.then(result => {
        unsubscribe()
        if (disconnected) return
        send({ kind: 'result', result })
        controller.close()
      })
    },
    cancel() {
      disconnected = true
      unsubscribe()
      run.cancel()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
}
