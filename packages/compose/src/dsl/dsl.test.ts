import { expect, test } from 'bun:test'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient, HarnessSdkError, type Client } from '@anureo/sdk'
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

test('checks local node declarations, ports, and execution options before dispatch', () => {
  const host = createDslHost({
    types: [{ id: 'Number@1', schema: z.number() }, { id: 'Model@1', schema: z.string() }],
    actions: [code('one', () => ({ value: 1 }))],
  })
  const node = 'node echo(n: Number) -> (value: Number) = agent { prompt: "Echo n" }'
  const source = `${node}\nworkflow run(n: Number): Number { step a = agent echo(n: n) return a.value }`
  expect(compile(source, host).plan.nodes[0]).toMatchObject({ kind: 'agent', action: 'echo@1', definition: { prompt: 'Echo n' } })
  for (const [invalid, expected] of [
    [source.replace('node echo', 'node one'), 'DSL_DUPLICATE_ACTION'],
    [source.replace('value: Number', 'value: Number, value: Number'), 'DSL_DUPLICATE_PORT'],
    [source.replace('-> (value: Number)', '-> ()'), 'DSL_REQUIRED_OUTPUT'],
    [source.replace('Echo n', ' '), 'DSL_EMPTY_PROMPT'],
    [source.replace('a.value', 'a.other'), 'DSL_UNKNOWN_PORT'],
    [source.replace('return', 'using { effort: "high" } return'), 'DSL_UNKNOWN_EXECUTION_OPTION'],
    [source.replace('return', 'using { model: n } return'), 'DSL_TYPE_MISMATCH'],
    [source.replace('return', 'using { model: "a", model: "b" } return'), 'DSL_DUPLICATE_BINDING'],
    ['workflow run(): Number { step a = code one using { model: "a" } return a.value }', 'DSL_INVALID_USING'],
  ]) {
    const result = compileWorkflow(invalid!, host.catalog)
    expect(result.ok ? undefined : result.diagnostics[0]?.code).toBe(expected!)
  }
  const compiled = compile(source, host)
  expect(() => runWorkflow(compiled, { n: 1 }, host, { maxConcurrency: 1 })).toThrow('cannot resolve execution')
})

test('uses auto by default and requires the host to authorize bypass', async () => {
  const submitted: (string | undefined)[] = []
  const client = {
    sessions: { create: async () => ({
      capabilities: { turn: { outputSchema: true } },
      submit: async ({ approvalMode }: { approvalMode?: string }) => {
        submitted.push(approvalMode)
        return { result: async () => ({ status: 'completed', text: '{"value":1}' }) }
      },
      close: async () => {}, dispose: async () => {},
    }) },
  } as unknown as Client
  const registry = {
    types: [{ id: 'Number@1', schema: z.number() }],
    actions: [{
      id: 'answer@1', kind: 'agent', inputs: [], outputs: [{ id: 'value', type: 'Number@1' }],
      prompt: () => 'One', options: () => ({ client, cwd: process.cwd() }),
    }],
  } as const
  const host = createDslHost(registry)
  const workflow = (options = '', params = '') => `workflow run(${params}): Number {
    step a = agent answer ${options}
    return a.value
  }`
  const check = (source: string, args: unknown = {}, target = host) =>
    runWorkflow(compile(source, target), args, target, { maxConcurrency: 1 })
  expect(await check(workflow()).result).toEqual({ status: 'succeeded', value: 1 })
  const parameterized = workflow('using { approvalMode: mode }', 'mode: ApprovalMode')
  expect(await check(parameterized, { mode: 'manual' }).result).toEqual({ status: 'succeeded', value: 1 })
  const denied = check(parameterized, { mode: 'bypass' })
  expect(await denied.result).toMatchObject({ status: 'failed' })
  expect(denied.snapshot().nodes.a).toMatchObject({ code: 'DSL_APPROVAL_BYPASS_DENIED' })
  const trusted = createDslHost({ ...registry, authorizeBypass: async ({ nodeId }) => nodeId === 'a' })
  expect(await check(parameterized, { mode: 'bypass' }, trusted).result).toEqual({ status: 'succeeded', value: 1 })
  expect(submitted).toEqual(['auto', 'manual', 'bypass'])
  expect(compileWorkflow(workflow('using { approvalMode: "always" }'), host.catalog)).toMatchObject({
    ok: false, diagnostics: [{ code: 'DSL_INVALID_LITERAL_TYPE' }],
  })
})

test('inlined workflow calls preserve dependencies on their local agents’ execution options', () => {
  const host = createDslHost({
    types: [{ id: 'Number@1', schema: z.number() }, { id: 'Model@1', schema: z.string() }],
    actions: [{ id: 'pick@1', kind: 'code', inputs: [], outputs: [{ id: 'model', type: 'Model@1' }], invoke: () => ({ model: 'example' }) }],
  })
  const result = compileWorkflow(`import "./lib.workflow"
workflow run(): Number {
  step using = code pick
  step call = workflow lib
  using.model -> call.selected
  return call.result
}`, host.catalog, {
    resolveImport: () => ({ id: './lib.workflow', source: `node echo() -> (value: Number) = agent { prompt: "Return one" }
workflow lib(selected: Model): Number {
  step a = agent echo using { model: selected }
  return a.value
}` }),
  })
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
  expect(result.workflow.plan.edges).toMatchObject([{ from: { node: 'using', port: 'model' }, to: { node: 'call.a', port: 'using.model' } }])
  expect(result.workflow.plan.nodes[1]).toMatchObject({ id: 'call.a', definition: { prompt: 'Return one' }, using: [{ id: 'model', type: 'Model@1' }] })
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

function textHost() {
  return createDslHost({
    types: [{ id: 'Text@1', schema: z.string() }, { id: 'Count@1', schema: z.number() }],
    actions: [{ id: 'relay@1', kind: 'code', inputs: [{ id: 'text', type: 'Text@1', required: true }],
      outputs: [{ id: 'text', type: 'Text@1' }], invoke: values => values }],
  })
}

async function relayed(source: string) {
  const host = textHost()
  return await runWorkflow(compile(source, host), {}, host, { maxConcurrency: 1 }).result
}

function firstCode(source: string) {
  const result = compileWorkflow(source, textHost().catalog)
  return result.ok ? undefined : result.diagnostics[0]!.code
}

test('text blocks keep line breaks, drop the delimiter lines and strip the closing indentation', async () => {
  const source = String.raw`workflow example(): Text {
    step a = code relay(text: """
      Review "this":
        - keep \n literal
      done
      """)
    return a.text
  }`
  expect(await relayed(source)).toEqual({ status: 'succeeded', value: 'Review "this":\n  - keep \\n literal\ndone' })
  expect(await relayed('workflow example(): Text { step a = code relay(text: """one\r\ntwo""") return a.text }'))
    .toEqual({ status: 'succeeded', value: 'one\ntwo' })
  expect(firstCode('workflow example(): Text { step a = code relay(text: """\n  x\n y\n  """) return a.text }')).toBe('DSL_INVALID_LITERAL')
})

test('constants bind as literals, take text blocks, and are checked against the port type', async () => {
  const source = `const GREETING = """
    hello
    world
    """
  const LABEL = "tag"
  workflow example(): Text {
    step a = code relay(text: GREETING)
    return a.text
  }`
  expect(await relayed(source)).toEqual({ status: 'succeeded', value: 'hello\nworld' })
  const binding = compile(source, textHost()).plan.bindings[0]!
  expect(binding.from).toEqual({ literal: 'hello\nworld' })
  expect(source.slice(binding.span.start, binding.span.end)).toBe('text: GREETING')
  for (const [text, code] of [
    ['const N = 1 workflow example(): Text { step a = code relay(text: N) return a.text }', 'DSL_INVALID_LITERAL_TYPE'],
    ['const A = "x" const A = "y" workflow example(): Text { step a = code relay(text: A) return a.text }', 'DSL_DUPLICATE_CONST'],
    ['const text = "x" workflow example(text: Text): Text { step a = code relay(text: text) return a.text }', 'DSL_DUPLICATE_CONST'],
    ['workflow example(): Text { step a = code relay(text: MISSING) return a.text }', 'DSL_UNKNOWN_INPUT'],
  ] as const) expect(firstCode(text)).toBe(code)
})

test('constants are scoped to their module and type errors point at the reference', async () => {
  const host = textHost()
  const files = {
    'main.workflow': `import "./child.workflow"
      const WORD = "parent"
      workflow main(): Text {
        step c = workflow child
        step a = code relay(text: WORD)
        return c.result
      }`,
    'child.workflow': `const WORD = "child"
      workflow child(): Text { step r = code relay(text: WORD) return r.text }`,
    'leak.workflow': `import "./child.workflow"
      workflow leak(): Text { step c = workflow child step a = code relay(text: WORD) return a.text }`,
  }
  const compiled = compileModules(files, 'main.workflow', host)
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
  expect(compiled.workflow.plan.bindings.map(binding => binding.from)).toEqual([{ literal: 'child' }, { literal: 'parent' }])
  const leaked = compileModules(files, 'leak.workflow', host)
  expect(leaked.ok ? undefined : leaked.diagnostics[0]!.code).toBe('DSL_UNKNOWN_INPUT')

  const source = 'const N = 1\nworkflow example(): Text { step a = code relay(text: N) return a.text }'
  const mismatch = compileWorkflow(source, host.catalog)
  expect(mismatch.ok).toBe(false)
  if (!mismatch.ok) {
    const { code, span } = mismatch.diagnostics[0]!
    expect(code).toBe('DSL_INVALID_LITERAL_TYPE')
    expect(source.slice(span.start, span.end)).toBe('N')
  }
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
