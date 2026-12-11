import { expect, test } from 'bun:test'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'
import { z } from 'zod'
import { compileWorkflow, createDslHost, runWorkflow, type PortValues } from './index'

const source = `workflow run(text: Text): Text {
  step echo = agent echo(text: text, tag: "bee")
  return echo.text
}`

test('an agent binding receives the validated input ports when choosing its options', async () => {
  const client = await createClient({ adapter: createScriptedAdapter(), identity: { adapterId: 'scripted', runtimeConfigId: 'dsl-options' } })
  const seen: PortValues[] = []
  try {
    const host = createDslHost({
      types: [{ id: 'Text@1', schema: z.string() }],
      actions: [{
        id: 'echo@1', kind: 'agent',
        inputs: [{ id: 'text', type: 'Text@1', required: true }, { id: 'tag', type: 'Text@1', required: false, default: 'none' }],
        outputs: [{ id: 'text', type: 'Text@1' }],
        prompt: ({ text }) => JSON.stringify({ text }),
        options: (_context, input) => { seen.push(input); return { client, cwd: process.cwd() } },
      }],
    })
    const compiled = compileWorkflow(source, host.catalog)
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
    expect(await runWorkflow(compiled.workflow, { text: 'hi' }, host, { maxConcurrency: 1 }).result).toEqual({ status: 'succeeded', value: 'hi' })
    expect(seen).toEqual([{ text: 'hi', tag: 'bee' }])
  } finally { await client.dispose() }
})
