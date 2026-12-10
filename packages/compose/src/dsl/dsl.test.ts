import { expect, test } from 'bun:test'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient, HarnessSdkError } from '@anureo/sdk'
import { z } from 'zod'
import { compileWorkflow, createDslHost, runWorkflow, type ActionBinding, type CompiledWorkflow, type PortValues, type RunEvent, type WorkflowHost } from './index'

const reviewSource = `
  workflow review(path: Path): Findings {
    // 📄 A named edge follows two step declarations.
    step read = code readDocument(path: path)
    step review = agent reviewDocument
    read.document -> review.document
    return review.findings
  }
`

function compile(source: string, host: WorkflowHost): CompiledWorkflow {
  const result = compileWorkflow(source, host.catalog)
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
  return result.workflow
}

function numberHost(actions: readonly ActionBinding[]) {
  return createDslHost({ types: [{ id: 'Number@1', schema: z.number() }], actions })
}

function code(name: string, invoke: Extract<ActionBinding, { kind: 'code' }>['invoke'], inputs: ActionBinding['inputs'] = []): ActionBinding {
  return { id: `${name}@1`, kind: 'code', inputs, outputs: [{ id: 'value', type: 'Number@1' }], invoke }
}

const input: ActionBinding['inputs'][number] = { id: 'value', type: 'Number@1', required: true }

test('compiles typed ports and runs code into a real SDK agent session using the scripted adapter', async () => {
  const adapter = createScriptedAdapter()
  const client = await createClient({ adapter, identity: { adapterId: 'scripted', runtimeConfigId: 'dsl' } })
  try {
    const host = createDslHost({
      types: [
        { id: 'Path@1', schema: z.string().min(1) },
        { id: 'Document@1', schema: z.strictObject({ text: z.string() }) },
        { id: 'Findings@1', schema: z.strictObject({ issues: z.array(z.string()) }) },
      ],
      actions: [
        {
          id: 'readDocument@1', kind: 'code', inputs: [{ id: 'path', type: 'Path@1', required: true }],
          outputs: [{ id: 'document', type: 'Document@1' }], invoke: ({ path }) => ({ document: { text: path } }),
        },
        {
          id: 'reviewDocument@1', kind: 'agent', inputs: [{ id: 'document', type: 'Document@1', required: true }],
          outputs: [{ id: 'findings', type: 'Findings@1' }],
          prompt: ({ document }) => JSON.stringify({ findings: { issues: [(document as { text: string }).text] } }),
          options: () => ({ client, cwd: process.cwd() }),
        },
      ],
    })
    const workflow = compile(reviewSource, host)
    const plan = JSON.parse(JSON.stringify(workflow.plan)) as typeof workflow.plan
    expect(plan.nodes.map(node => node.id)).toEqual(['read', 'review'])
    expect(plan.edges).toHaveLength(1)
    expect(reviewSource.slice(plan.edges[0]!.span.start, plan.edges[0]!.span.end)).toBe('read.document -> review.document')
    expect(plan.nodes[0]!.outputs[0]).toEqual({ id: 'document', type: 'Document@1' })
    expect(plan.result.type).toBe('Findings@1')
    expect(adapter.opened).toHaveLength(0)
    expect(() => runWorkflow(workflow, { path: '' }, host, { maxConcurrency: 2 })).toThrow('does not match')
    expect(() => runWorkflow({ plan } as CompiledWorkflow, { path: 'a' }, host, { maxConcurrency: 2 })).toThrow('compiled workflow')
    expect(adapter.opened).toHaveLength(0)

    const run = runWorkflow(workflow, { path: 'intro.md' }, host, { maxConcurrency: 2 })
    const events: RunEvent[] = []
    run.subscribe(event => events.push(event))
    expect(await run.result).toEqual({ status: 'succeeded', value: { issues: ['intro.md'] } })
    expect(run.readNodeOutputs('review')).toEqual({ findings: { issues: ['intro.md'] } })
    expect(events.filter(event => event.kind === 'node').map(event => `${event.nodeId}/${event.state.status}`)).toEqual([
      'read/running', 'read/succeeded', 'review/running', 'review/succeeded',
    ])
    expect(run.snapshot().seq).toBe(events.at(-1)!.seq)
    expect(adapter.opened).toHaveLength(1)
  } finally {
    await client.dispose()
  }
})

test('reports invalid links, duplicate bindings, missing inputs, literal and return types at their source', () => {
  const host = createDslHost({
    types: [{ id: 'Number@1', schema: z.number() }, { id: 'Text@1', schema: z.string() }],
    actions: [code('relay', value => value, [input]), code('read', () => ({ value: 1 }))],
  })
  for (const [signature, body, expected, excerpt] of [
    ['(): Number', 'step a = code relay step b = code relay a.value -> b.value b.value -> a.value return a.value', 'DSL_CYCLE', 'b.value -> a.value'],
    ['(): Number', 'step a = code read step b = code relay a.other -> b.value return b.value', 'DSL_UNKNOWN_PORT', 'other'],
    ['(n: Number): Number', 'step a = code read step b = code relay(value: n) a.value -> b.value return b.value', 'DSL_DUPLICATE_BINDING', 'a.value -> b.value'],
    ['(): Number', 'step a = code relay return a.value', 'DSL_REQUIRED_INPUT', 'a'],
    ['(): Number', 'step a = code relay(value: "bad") return a.value', 'DSL_INVALID_LITERAL_TYPE', '"bad"'],
    ['(): Text', 'step a = code read return a.value', 'DSL_TYPE_MISMATCH', 'value'],
  ]) {
    const source = `workflow example${signature} { ${body} }`
    const result = compileWorkflow(source, host.catalog)
    if (result.ok) throw new Error(`Expected ${expected}`)
    const { code, span } = result.diagnostics[0]!
    expect(code).toBe(expected!)
    expect(source.slice(span.start, span.end)).toBe(excerpt!)
  }
})

test('applies only missing defaults and preserves falsy and null data through ports', async () => {
  const host = createDslHost({
    types: [{ id: 'OptionalFlag@1', schema: z.boolean().nullable() }],
    actions: [{
      id: 'relay@1', kind: 'code', inputs: [{ id: 'value', type: 'OptionalFlag@1', required: false, default: true }],
      outputs: [{ id: 'value', type: 'OptionalFlag@1' }], invoke: values => values,
    }],
  })
  for (const [binding, expected] of [['', true], ['(value: false)', false], ['(value: null)', null]] as const) {
    const workflow = compile(`workflow example(): OptionalFlag { step a = code relay${binding} return a.value }`, host)
    const run = runWorkflow(workflow, {}, host, { maxConcurrency: 1 })
    expect(await run.result).toEqual({ status: 'succeeded', value: expected })
  }
})

test('parses object and array literals with exact UTF-16 ranges', async () => {
  const host = createDslHost({
    types: [{ id: 'Data@1', schema: z.strictObject({ items: z.array(z.string()) }) }],
    actions: [{ id: 'relay@1', kind: 'code', inputs: [{ id: 'data', type: 'Data@1', required: true }],
      outputs: [{ id: 'data', type: 'Data@1' }], invoke: values => values }],
  })
  const source = String.raw`workflow example(): Data {
    // 文書 📄
    step a = code relay(data: {"items":["hello", "line\nbreak"]})
    return a.data
  }`
  const workflow = compile(source, host)
  const span = workflow.plan.bindings[0]!.span
  expect(source.slice(span.start, span.end)).toBe(String.raw`data: {"items":["hello", "line\nbreak"]}`)
  const run = runWorkflow(workflow, {}, host, { maxConcurrency: 1 })
  expect(await run.result).toEqual({ status: 'succeeded', value: { items: ['hello', 'line\nbreak'] } })
})

test('a changed host contract rejects the compiled graph before dispatch', () => {
  let calls = 0
  const action = code('read', () => { calls++; return { value: 1 } })
  const host = numberHost([action])
  const workflow = compile('workflow example(): Number { step a = code read return a.value }', host)
  const changed = createDslHost({ types: [{ id: 'Number@1', schema: z.number().min(2) }], actions: [action] })
  expect(() => runWorkflow(workflow, {}, changed, { maxConcurrency: 1 })).toThrow('differs from the compiled plan')
  expect(calls).toBe(0)
})

test('counts distinct predecessors and keeps independent work under the concurrency limit', async () => {
  const started: string[] = []
  const release = Promise.withResolvers<void>()
  const firstStarted = Promise.withResolvers<void>()
  const host = numberHost([
    {
      id: 'pair@1', kind: 'code', inputs: [], outputs: [{ id: 'left', type: 'Number@1' }, { id: 'right', type: 'Number@1' }],
      async invoke() { started.push('pair'); firstStarted.resolve(); await release.promise; return { left: 2, right: 3 } },
    },
    code('other', () => { started.push('independent'); return { value: 0 } }),
    code('sum', ({ left, right }) => {
      started.push('sum')
      return { value: Number(left) + Number(right) }
    }, [{ ...input, id: 'left' }, { ...input, id: 'right' }]),
  ])
  const workflow = compile(`workflow example(): Number {
    step a = code pair step b = code other step c = code sum
    a.left -> c.left a.right -> c.right
    return c.value
  }`, host)
  const run = runWorkflow(workflow, {}, host, { maxConcurrency: 1 })
  await firstStarted.promise
  expect(started).toEqual(['pair'])
  expect(run.snapshot().nodes.b?.status).toBe('pending')
  release.resolve()
  expect(await run.result).toEqual({ status: 'succeeded', value: 5 })
  expect(started).toEqual(['pair', 'independent', 'sum'])
})

test('keeps unknown evidence, skips dependent nodes and completes the other branch', async () => {
  const host = numberHost([
    code('bad', () => { throw new HarnessSdkError('REMOTE_LOST', 'private details', false, true) }),
    code('other', () => ({ value: 0 })),
    code('relay', values => values, [input]),
  ])
  const workflow = compile(`workflow example(): Number {
    step a = code bad step b = code relay step c = code other
    a.value -> b.value return c.value
  }`, host)
  const run = runWorkflow(workflow, {}, host, { maxConcurrency: 2 })
  run.subscribe(() => { throw new Error('disconnected observer') })
  expect(await run.result).toEqual({ status: 'unknown' })
  expect(run.snapshot().nodes).toEqual({
    a: { status: 'unknown', code: 'REMOTE_LOST' }, b: { status: 'skipped', code: 'DSL_UPSTREAM_FAILED' }, c: { status: 'succeeded' },
  })
  expect(run.readNodeOutputs('c')).toEqual({ value: 0 })
})

test('rejects invalid step output before dispatching the downstream node', async () => {
  let calls = 0
  const host = numberHost([code('bad', () => ({ value: 'private data' })), code('relay', values => { calls++; return values }, [input])])
  const workflow = compile(`workflow example(): Number {
    step a = code bad step b = code relay a.value -> b.value return b.value
  }`, host)
  const run = runWorkflow(workflow, {}, host, { maxConcurrency: 2 })
  expect(await run.result).toEqual({ status: 'failed' })
  expect(run.snapshot().nodes.a).toEqual({ status: 'failed', code: 'DSL_INVALID_STEP_OUTPUT' })
  expect(calls).toBe(0)
})

test('cancellation inside a listener prevents handoff and keeps sequence order for other listeners', async () => {
  const called: PortValues[] = []
  const host = numberHost([code('write', values => { called.push(values); return { value: 1 } })])
  const workflow = compile('workflow example(): Number { step a = code write step b = code write return b.value }', host)
  const run = runWorkflow(workflow, {}, host, { maxConcurrency: 1 })
  const seq: number[] = []
  run.subscribe(event => { if (event.kind === 'node' && event.state.status === 'running') run.cancel() })
  run.subscribe(event => seq.push(event.seq))
  expect(await run.result).toEqual({ status: 'cancelled' })
  expect(called).toEqual([])
  expect(seq).toEqual([1, 2, 3, 4])
})
