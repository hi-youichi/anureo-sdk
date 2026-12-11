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

const numberTypeHost = (log: string[] = []) => numberHost([
  code('read', () => { log.push('read'); return { value: 1 } }),
  code('double', ({ value }) => { log.push('double'); return { value: Number(value) * 2 } }, [input]),
  code('add', ({ left, right }) => ({ value: Number(left) + Number(right) }), [{ ...input, id: 'left' }, { ...input, id: 'right' }]),
])

function compileModules(files: Record<string, string>, root: string, host: WorkflowHost) {
  return compileWorkflow(files[root]!, host.catalog, {
    id: root,
    resolveImport: (specifier, importer) => {
      const id = specifier.replace(/^\.\//, '')
      return id in files ? { id, source: files[id]! } : undefined
    },
  })
}

test('imports a workflow as a call and expands it into prefixed nodes', async () => {
  const log: string[] = []
  const host = numberTypeHost(log)
  const files = {
    'main.workflow': `import "./twice.workflow"
      workflow main(n: Number): Number {
        step a = workflow twice(n: n)
        step b = workflow twice
        step sum = code add
        step one = code read
        one.value -> b.n
        a.result -> sum.left
        b.result -> sum.right
        return sum.value
      }`,
    'twice.workflow': `workflow twice(n: Number): Number {
      step first = code double(value: n)
      step second = code double
      first.value -> second.value
      return second.value
    }`,
  }
  const result = compileModules(files, 'main.workflow', host)
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
  const { plan } = result.workflow
  expect(plan.nodes.map(node => node.id)).toEqual(['a.first', 'a.second', 'b.first', 'b.second', 'sum', 'one'])
  // Inlined nodes point at the call that created them, not at the imported file.
  const call = plan.nodes[0]!.span
  expect(files['main.workflow'].slice(call.start, call.end)).toBe('step a = workflow twice(n: n)')
  expect(plan.result.from).toEqual({ node: 'sum', port: 'value' })

  const run = runWorkflow(result.workflow, { n: 5 }, host, { maxConcurrency: 4 })
  // a: 5 * 4 = 20; b: 1 * 4 = 4
  expect(await run.result).toEqual({ status: 'succeeded', value: 24 })
  expect(run.readNodeOutputs('a.second')).toEqual({ value: 20 })
  expect(run.readNodeOutputs('b.second')).toEqual({ value: 4 })
})

test('supports a literal argument, nested imports and a call result as the workflow result', async () => {
  const host = numberTypeHost()
  const files = {
    'main.workflow': 'import "./outer.workflow"\nworkflow main(): Number { step o = workflow outer(n: 3) return o.result }',
    'outer.workflow': 'import "./inner.workflow"\nworkflow outer(n: Number): Number { step i = workflow inner(n: n) return i.result }',
    'inner.workflow': 'workflow inner(n: Number): Number { step d = code double(value: n) return d.value }',
  }
  const result = compileModules(files, 'main.workflow', host)
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
  expect(result.workflow.plan.nodes.map(node => node.id)).toEqual(['o.i.d'])
  expect(result.workflow.plan.result.from).toEqual({ node: 'o.i.d', port: 'value' })
  expect(await runWorkflow(result.workflow, {}, host, { maxConcurrency: 1 }).result).toEqual({ status: 'succeeded', value: 6 })
})

test('reports import problems at the import and call, and attributes errors to the imported module', () => {
  const host = numberTypeHost()
  const lib = 'workflow lib(n: Number): Number { step d = code double(value: n) return d.value }'
  for (const [files, expected, excerpt, module] of [
    [{ 'main.workflow': 'import "./missing.workflow" workflow main(): Number { step a = code read return a.value }' }, 'DSL_IMPORT_NOT_FOUND', 'import "./missing.workflow"', undefined],
    [{ 'main.workflow': 'import "./a.workflow" import "./a.workflow" workflow main(): Number { step a = code read return a.value }', 'a.workflow': lib }, 'DSL_DUPLICATE_IMPORT', 'import "./a.workflow"', undefined],
    [{ 'main.workflow': 'import "./lib.workflow" workflow lib(): Number { step a = code read return a.value }', 'lib.workflow': lib }, 'DSL_DUPLICATE_IMPORT', 'import "./lib.workflow"', undefined],
    [{ 'main.workflow': 'import "./a.workflow" workflow main(): Number { step a = code read return a.value }', 'a.workflow': 'import "./main.workflow"\nworkflow a(): Number { step a = code read return a.value }' }, 'DSL_IMPORT_CYCLE', 'import "./main.workflow"', 'a.workflow'],
    [{ 'main.workflow': 'workflow main(): Number { step c = workflow lib(n: 1) return c.result }' }, 'DSL_UNKNOWN_WORKFLOW', 'lib', undefined],
    [{ 'main.workflow': 'import "./lib.workflow" workflow main(): Number { step c = workflow lib return c.result }', 'lib.workflow': lib }, 'DSL_REQUIRED_INPUT', 'c', undefined],
    [{ 'main.workflow': 'import "./lib.workflow" workflow main(): Number { step c = workflow lib(n: "x") return c.result }', 'lib.workflow': lib }, 'DSL_INVALID_LITERAL_TYPE', '"x"', undefined],
    [{ 'main.workflow': 'import "./lib.workflow" workflow main(): Number { step c = workflow lib(n: 1) return c.value }', 'lib.workflow': lib }, 'DSL_UNKNOWN_PORT', 'value', undefined],
    [{ 'main.workflow': 'import "./bad.workflow" workflow main(): Number { step a = code read return a.value }', 'bad.workflow': 'workflow bad(): Number { step a = code missing return a.value }' }, 'DSL_UNKNOWN_ACTION', 'missing', 'bad.workflow'],
    [{ 'main.workflow': 'import "./lib.workflow" workflow main(): Number { step c = workflow lib(n: 1) step a = code double c.result -> a.value a.value -> c.n return a.value }', 'lib.workflow': lib }, 'DSL_DUPLICATE_BINDING', 'a.value -> c.n', undefined],
  ] as const) {
    const result = compileModules(files as Record<string, string>, 'main.workflow', host)
    if (result.ok) throw new Error(`Expected ${expected}`)
    const diagnostic = result.diagnostics[0]!
    const text = files[(diagnostic.module ?? 'main.workflow') as keyof typeof files] as string
    expect(diagnostic.code).toBe(expected)
    expect(diagnostic.module).toBe(module)
    expect(text.slice(diagnostic.span.start, diagnostic.span.end)).toBe(excerpt)
  }
})

test('detects a cycle that runs through an imported workflow and rejects imports without a resolver', () => {
  const host = numberTypeHost()
  const lib = 'workflow lib(n: Number): Number { step d = code double(value: n) return d.value }'
  const cycle = compileModules({
    'main.workflow': 'import "./lib.workflow" workflow main(): Number { step c = workflow lib step a = code double c.result -> a.value a.value -> c.n return a.value }',
    'lib.workflow': lib,
  }, 'main.workflow', host)
  expect(cycle.ok ? undefined : cycle.diagnostics[0]!.code).toBe('DSL_CYCLE')
  const unavailable = compileWorkflow(`import "./lib.workflow" ${lib.replace('lib', 'main')}`, host.catalog)
  expect(unavailable.ok ? undefined : unavailable.diagnostics[0]!.code).toBe('DSL_IMPORT_UNAVAILABLE')
})
