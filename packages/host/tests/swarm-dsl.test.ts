import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createScriptedAdapter } from '@anureo/conformance'
import { validateJsonSchema, type McpServer } from '@anureo/protocol'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection } from '../src/host'
import { createSwarmWorkflowAuthoring } from '../src/swarm-dsl'
import { HarnessStore } from '../src/sqlite-bun'
import type { HostEvent } from '../src/protocol'

const source = `workflow review(path: Path): ReviewFindings {
  step read = code readDocument(path: path)
  step review = agent reviewDocument
  read.document -> review.document
  return review.findings
}
`

test('pins reviewed DSL files and persists live steps, the matching Bee, and the structured result', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-dsl-'))
  const directory = path.join(cwd, '.anureo', 'compose')
  const file = path.join(directory, 'review.workflow')
  const store = new HarnessStore(':memory:')
  const allowed = (userId: string): HostConnection => ({ id: userId, principal: () => ({ userId, mode: 'on' }), send() {} })
  const editor = allowed('editor')
  const viewer = allowed('viewer')
  const submitted: string[] = []
  const host = new HarnessHost({
    store, projectRoot: () => cwd, enableWorkflowDsl: true,
    can: (principal, _project, minimum) => principal.userId === 'editor' || minimum === 'viewer',
    runtimes: [{
      id: 'fake', adapterId: 'scripted',
      create: () => createClient({
        identity: { adapterId: 'scripted', runtimeConfigId: 'fake' },
        adapter: createScriptedAdapter({
          async execute(call, sink) {
            if (call.method !== 'input/submit') return
            submitted.push(call.params.input.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'))
            const turnId = randomUUID()
            await sink.emit({ type: 'turn/started', payload: { turnId } })
            await sink.emit({ type: 'item/completed', payload: {
              item: { type: 'agentMessage', id: 'answer', phase: 'final', text: JSON.stringify({ findings: { issues: ['Add a summary.'] } }) },
            } }, { turnId })
            await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
            return { submissionId: call.params.submissionId, accepted: true, disposition: 'started', turnId }
          },
        }),
      }),
    }],
  })
  try {
    await mkdir(directory, { recursive: true })
    await Promise.all([writeFile(file, source), writeFile(path.join(directory, 'ignore.ts'), 'ignored'), writeFile(path.join(cwd, 'intro.md'), 'Document contents')])
    for (const connection of [editor, viewer]) {
      await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    }
    const created = await host.request(editor, 'hx.session.create', {
      projectId: 'project', runtimeConfigId: 'fake', executionMode: 'swarm', idempotencyKey: 'create',
    })
    const sessionId = created.sessionId!
    const session = await host.request(editor, 'hx.session.get', { sessionId })
    expect(session.hostCapabilities?.workflowDsl).toBe(true)
    await expect(host.request(viewer, 'hx.compose.dsl.inspect', { sessionId })).rejects.toMatchObject({ code: 'PROJECT_FORBIDDEN' })
    await expect(host.request(editor, 'hx.compose.dsl.inspect', { sessionId, file: '../review.workflow' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect(await host.request(editor, 'hx.compose.dsl.inspect', { sessionId })).toEqual({ kind: 'files', files: ['review.workflow'] })
    const preview = await host.request(editor, 'hx.compose.dsl.inspect', { sessionId, file: 'review.workflow' })
    if (preview.kind !== 'workflow') throw new Error(JSON.stringify(preview))
    expect(validateJsonSchema(preview.inputs[0]!.schema, 'intro.md')).toBe(true)
    expect(preview.graph.edges).toEqual([{ from: 'read', to: 'review', output: 'document', input: 'document' }])
    const launch = async (idempotencyKey: string, args: object) => {
      const { turnId } = await host.request(editor, 'hx.turn.start', {
        sessionId, idempotencyKey, expectedRevision: store.session(sessionId).revision,
        input: [{ type: 'text', text: '/compose dsl ' + JSON.stringify({ file: 'review.workflow', revision: preview.revision, args }) }],
      })
      const deadline = Date.now() + 3000
      do {
        const page = await host.request(editor, 'hx.events.read', { sessionId, afterSeq: 0 })
        const events: HostEvent['event'][] = page.events.filter(event => event.turnId === turnId).map(event => event.event)
        if (events.some(event => event.type === 'turn/completed')) return events
        await Bun.sleep(10)
      } while (Date.now() < deadline)
      throw new Error('Workflow turn did not settle')
    }
    await writeFile(file, source.replace('reviewDocument', 'unknownAction'))
    const diagnostics = await host.request(editor, 'hx.compose.dsl.inspect', { sessionId, file: 'review.workflow' })
    expect(diagnostics).toMatchObject({ kind: 'diagnostics', diagnostics: [{ line: 3 }] })
    expect(await launch('stale', { path: 'intro.md' })).toContainEqual(expect.objectContaining({
      type: 'turn/completed', payload: expect.objectContaining({ status: 'failed', error: expect.objectContaining({ code: 'SWARM_DSL_REVISION_CHANGED' }) }),
    }))
    expect(submitted).toHaveLength(0)
    await writeFile(file, source)
    const denied = await launch('outside', { path: '../intro.md' })
    expect(denied).toContainEqual(expect.objectContaining({ type: 'item/completed', payload: { item: expect.objectContaining({
      extensions: { swarm: { compose: expect.objectContaining({ workflow: expect.objectContaining({
        snapshot: expect.objectContaining({ nodes: { read: { status: 'failed', code: 'DSL_WORKSPACE_PATH_INVALID' }, review: { status: 'skipped', code: 'DSL_UPSTREAM_FAILED' } } }),
      }) }) } },
    }) } }))
    expect(submitted).toHaveLength(0)
    const events = await launch('run', { path: 'intro.md' })
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toContain('Document contents')
    const completed = events.flatMap(event => event.type === 'item/completed' ? [event.payload.item] : [])
    const card = completed.find(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
    expect(card).toMatchObject({ status: 'completed', extensions: { swarm: { compose: { workflow: {
      snapshot: { status: 'succeeded', nodes: { read: { status: 'succeeded' }, review: { status: 'succeeded' } } },
      result: { issues: ['Add a summary.'] },
    } } } } })
    expect(completed.find(item => item.type === 'subagent')).toMatchObject({
      extensions: { swarm: { compose: { runItemId: card?.id, workflowNodeId: 'review' } } },
    })
    expect(events.some(event => event.type === 'item/delta' && event.payload.itemId === card?.id)).toBe(true)
  } finally {
    await host.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 15_000)

test('an inline workflow carries a long document and returns its full result through Swarm tools and events', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-authored-dsl-'))
  const source = `node extract(context: Text) -> (text: Text) = agent { prompt: "Extract facts" }
workflow briefing(path: Path): Text {
  step read = code readText(path: path)
  step facts = agent extract
  step gaps = agent respond(task: "Identify gaps")
  step merge = code joinText
  step summary = agent respond(task: "Combine the results")
  read.text -> facts.context
  read.text -> gaps.context
  facts.text -> merge.left
  gaps.text -> merge.right
  merge.text -> summary.context
  return summary.text
}`
  const userRequest = 'Design and run a workflow to extract facts and gaps from brief.md, then combine the results.'
  const brief = `Project brief ${'資料'.repeat(34 * 1024)}`
  const summary = `Facts and gaps combined.\n${'結論'.repeat(4 * 1024)}`
  let tools: Extract<McpServer, { type: 'http' }> | undefined
  let mainInstructions = ''
  let requests = 0
  const agentInputs: string[] = []
  async function mcp(server: Extract<McpServer, { type: 'http' }>, method: string, params: object = {}) {
    const response = await fetch(server.url, {
      method: 'POST', headers: { ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requests, method, params }),
    })
    const envelope = await response.json() as { result: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] } }
    if (!response.ok || !envelope.result || envelope.result.isError) throw new Error(JSON.stringify(envelope))
    return envelope.result
  }
  const call = async (name: string, args: object = {}) => {
    if (!tools) throw new Error('The main Swarm tools were not installed')
    return JSON.parse((await mcp(tools, 'tools/call', { name, arguments: args })).content![0]!.text)
  }
  const store = new HarnessStore(':memory:')
  const host = new HarnessHost({
    store, projectRoot: () => cwd, can: () => true, enableWorkflowDsl: true,
    runtimes: [{
      id: 'fake', adapterId: 'scripted',
      create: () => createClient({
        identity: { adapterId: 'scripted', runtimeConfigId: 'fake' },
        adapter: createScriptedAdapter({
          async onOpen(params) {
            const main = params.mcpServers?.find(server => server.name === 'anureo-swarm')
            if (main?.type === 'http') {
              tools = main
              mainInstructions = params.instructions ?? ''
            }
            const member = params.mcpServers?.find(server => server.name === 'anureo-swarm-member')
            if (member?.type === 'http') {
              expect((await mcp(member, 'tools/list')).tools?.some(tool => tool.name === 'compose_dsl_run')).toBe(false)
            }
          },
          async execute(request, sink) {
            if (request.method !== 'input/submit') return
            const turnId = randomUUID()
            await sink.emit({ type: 'turn/started', payload: { turnId } })
            const prompt = request.params.input.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
            let text: string
            if (prompt === userRequest) {
              expect(mainInstructions).toContain('compose_dsl_validate')
              const catalog = await call('compose_dsl_catalog')
              expect(catalog.catalog.actions.map((action: { id: string }) => action.id)).toContain('respond@1')
              expect(await call('compose_dsl_validate', { source: source.replace('code readText', 'code unknown') })).toMatchObject({ ok: false, diagnostics: [{ line: 3 }] })
              expect(await call('compose_dsl_validate', { source })).toMatchObject({ ok: true, graph: { id: 'briefing' }, inputs: [{ id: 'path', required: true }] })
              expect(agentInputs).toHaveLength(0)
              const launch = { source, args: { path: 'brief.md' }, operationKey: catalog.operationScope + ':briefing' }
              const [first, retry] = await Promise.all([call('compose_dsl_run', launch), call('compose_dsl_run', launch)])
              expect(first).toMatchObject({ ok: true, composeId: 'briefing' })
              expect(retry.runId).toBe(first.runId)
              await expect(call('compose_dsl_run', { ...launch, args: { path: 'another.md' } })).rejects.toThrow('SWARM_OPERATION_CONFLICT')
              const status = await call('compose_status', { runId: first.runId, timeoutMs: 5000 })
              expect(status).toMatchObject({ status: 'completed', workflow: { result: summary } })
              text = status.workflow.result
            } else {
              agentInputs.push(prompt)
              const answer = prompt.includes('Extract facts') ? 'Extracted facts.' : prompt.includes('Identify gaps') ? 'Identified gaps.' : summary
              text = JSON.stringify({ text: answer })
            }
            await sink.emit({ type: 'item/completed', payload: { item: { id: 'answer', type: 'agentMessage', phase: 'final', text } } }, { turnId })
            await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
            return { submissionId: request.params.submissionId, accepted: true, disposition: 'started', turnId }
          },
        }),
      }),
    }],
  })
  const finished = Promise.withResolvers<void>()
  const connection: HostConnection = {
    id: 'authored-dsl', principal: () => ({ userId: 'editor', mode: 'on' }),
    send(message) {
      if (message.method === 'hx.event' && (message.params as HostEvent).event.type === 'turn/completed') finished.resolve()
    },
  }
  try {
    await writeFile(path.join(cwd, 'brief.md'), brief)
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const { sessionId } = await host.request(connection, 'hx.session.create', {
      projectId: 'project', runtimeConfigId: 'fake', executionMode: 'swarm', idempotencyKey: 'create',
    })
    await host.request(connection, 'hx.events.subscribe', { sessionId: sessionId!, afterSeq: 0 })
    await host.request(connection, 'hx.turn.start', {
      sessionId: sessionId!, idempotencyKey: 'run', expectedRevision: store.session(sessionId!).revision,
      input: [{ type: 'text', text: userRequest }],
    })
    await finished.promise
    expect(agentInputs).toHaveLength(3)
    expect(agentInputs.filter(prompt => prompt.includes(brief))).toHaveLength(2)
    expect(agentInputs.find(prompt => prompt.includes('Combine the results'))).toContain('Extracted facts.')
    expect(agentInputs.find(prompt => prompt.includes('Combine the results'))).toContain('Identified gaps.')
    const { events } = await host.request(connection, 'hx.events.read', { sessionId: sessionId!, afterSeq: 0 })
    const items = events.flatMap(({ event }) => event.type === 'item/completed' ? [event.payload.item] : [])
    const cards = items.filter(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ extensions: { swarm: { compose: { workflow: { source, result: summary } } } } })
    expect(items).toContainEqual(expect.objectContaining({ type: 'agentMessage', text: summary }))
  } finally {
    await host.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 15_000)

test('a profile input binds the node client to a fixed Bee', async () => {
  const authoring = createSwarmWorkflowAuthoring(process.cwd())
  const source = `workflow ask(task: Text): Text {
  step first = agent respond(task: task, profile: "project/tester")
  step second = agent respond(profile: "reviewer")
  step third = agent respond
  first.text -> second.task
  second.text -> third.task
  return third.text
}`
  const compiled = authoring.compile(source)
  expect(compiled.ok).toBe(true)
  if (!compiled.ok) return
  const bindings: Record<string, unknown> = {}
  const client = await createClient({
    identity: { adapterId: 'scripted', runtimeConfigId: 'profile-binding' },
    adapter: createScriptedAdapter({
      async execute(request, sink) {
        if (request.method !== 'input/submit') return
        const turnId = randomUUID()
        await sink.emit({ type: 'turn/started', payload: { turnId } })
        await sink.emit({ type: 'item/completed', payload: { item: { id: 'answer', type: 'agentMessage', phase: 'final', text: JSON.stringify({ text: 'done' }) } } }, { turnId })
        await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
        return { submissionId: request.params.submissionId, accepted: true, disposition: 'started', turnId }
      },
    }),
  })
  try {
    const run = compiled.workflow.run({ task: 'go' }, (nodeId, options) => { bindings[nodeId] = options?.profile; return client })
    expect(await run.result).toMatchObject({ status: 'succeeded' })
  } finally { await client.dispose() }
  expect(bindings).toEqual({ first: { id: 'tester', scope: 'project' }, second: { id: 'reviewer' }, third: undefined })
  expect(authoring.compile(source.replace('"project/tester"', '"Not A Bee"')).ok).toBe(false)
  expect(authoring.catalog.types.map(type => type.id)).toContain('BeeProfile@1')
})

test('DSL-defined and registered agents use the selected runtime and keep named outputs', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-dsl-harness-'))
  const directory = path.join(cwd, '.anureo', 'compose')
  const store = new HarnessStore(':memory:')
  const connection: HostConnection = { id: 'workflow-harness', principal: () => ({ userId: 'editor', mode: 'on' }), send() {} }
  const members: Array<{ harness: string; model?: string; permissionMode?: unknown }> = []
  const prompts: string[] = []
  const runtime = (id: string, adapterId: string) => ({
    id, adapterId,
    create: () => createClient({
      identity: { adapterId, runtimeConfigId: id },
      adapter: createScriptedAdapter({
        async onOpen(params) {
          if (params.mcpServers?.some(server => server.name === 'anureo-swarm-member')) {
            members.push({ harness: id, model: params.model, permissionMode: params.config?.permissionMode })
          }
        },
        async execute(request, sink) {
          if (request.method !== 'input/submit') return
          const turnId = randomUUID()
          const prompt = request.params.input.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
          prompts.push(prompt)
          const result = prompt.includes('Summarize and retain source') ? { summary: `summary from ${id}`, text: id } : { text: id }
          await sink.emit({ type: 'turn/started', payload: { turnId } })
          await sink.emit({ type: 'item/completed', payload: {
            item: { id: 'answer', type: 'agentMessage', phase: 'final', text: JSON.stringify(result) },
          } }, { turnId })
          await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
          return { submissionId: request.params.submissionId, accepted: true, disposition: 'started', turnId }
        },
      }),
    }),
  })
  const host = new HarnessHost({
    store, projectRoot: () => cwd, can: () => true, enableWorkflowDsl: true,
    runtimes: [runtime('codex-native', 'codex'), runtime('claude-native', 'claude')],
  })
  const workflow = `node summarize(task: Text) -> (summary: Text, text: Text) = agent {
  prompt: "Summarize and retain source"
}
workflow select(target: Harness, picked: Model): Text {
  step first = agent summarize(task: "Start") using { harness: target model: picked }
  step second = agent respond(model: "codex-model")
  step third = agent respond using { harness: "claude-native" }
  first.summary -> second.task
  second.text -> third.task
  return third.text
}`
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(path.join(directory, 'select.workflow'), workflow)
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    const { sessionId } = await host.request(connection, 'hx.session.create', {
      projectId: 'project', runtimeConfigId: 'codex-native', model: 'main-model', config: { permissionMode: 'read-only' },
      executionMode: 'swarm', idempotencyKey: 'create',
    })
    const preview = await host.request(connection, 'hx.compose.dsl.inspect', { sessionId: sessionId!, file: 'select.workflow' })
    if (preview.kind !== 'workflow') throw new Error(JSON.stringify(preview))
    const launch = async (target: string) => {
      const { turnId } = await host.request(connection, 'hx.turn.start', {
        sessionId: sessionId!, expectedRevision: store.session(sessionId!).revision, idempotencyKey: target,
        input: [{ type: 'text', text: '/compose dsl ' + JSON.stringify({ file: 'select.workflow', revision: preview.revision, args: { target, picked: 'provider/model' } }) }],
      })
      const deadline = Date.now() + 8000
      do {
        const page = await host.request(connection, 'hx.events.read', { sessionId: sessionId!, afterSeq: 0 })
        const events = page.events.filter(event => event.turnId === turnId).map(event => event.event)
        if (events.some(event => event.type === 'turn/completed')) {
          return events.flatMap(event => event.type === 'item/completed' ? [event.payload.item] : [])
            .find(item => item.type === 'toolCall' && item.mcp?.tool === 'compose_run')
        }
        await Bun.sleep(10)
      } while (Date.now() < deadline)
      throw new Error('Workflow turn did not settle')
    }
    expect(await launch('claude-native')).toMatchObject({ status: 'completed', extensions: { swarm: { compose: { workflow: { result: 'claude-native' } } } } })
    expect(members).toEqual([
      { harness: 'claude-native', model: 'provider/model', permissionMode: 'plan' },
      { harness: 'codex-native', model: 'codex-model', permissionMode: 'read-only' },
      { harness: 'claude-native', model: undefined, permissionMode: 'plan' },
    ])
    expect(JSON.parse(prompts[0]!).task).toContain(JSON.stringify({ task: 'Start' }))
    expect(prompts[1]).toContain('summary from claude-native')
    expect(host.capacity('claude-native').busy).toBe(0)
    expect(await launch('unregistered')).toMatchObject({ status: 'failed', extensions: { swarm: { compose: { workflow: {
      snapshot: { nodes: { first: { status: 'failed', code: 'HARNESS_UNAVAILABLE' }, second: { status: 'skipped' } } },
    } } } } })
    expect(members).toHaveLength(3)
  } finally {
    await host.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 25_000)

test('a Swarm session browses its project catalog snapshot and runs a workflow on a discovered Bee', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'anureo-host-profile-dsl-'))
  const source = (profile: string) => `workflow audit(): Text {
  step check = agent respond(task: "Check boundaries", profile: "${profile}")
  return check.text
}`
  const request = 'Run the audit workflow on the tester Bee.'
  const memberInstructions: string[] = []
  let tools: Extract<McpServer, { type: 'http' }> | undefined
  let mainInstructions = ''
  let ordinarySessionTools: McpServer[] | undefined
  let requests = 0
  const mcp = async (server: Extract<McpServer, { type: 'http' }>, method: string, params: object = {}) => {
    const response = await fetch(server.url, {
      method: 'POST', headers: { ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requests, method, params }),
    })
    const envelope = await response.json() as { result: { isError?: boolean; content?: { text: string }[] } }
    return envelope.result
  }
  const call = async (name: string, args: object = {}) => JSON.parse((await mcp(tools!, 'tools/call', { name, arguments: args })).content![0]!.text)
  const skipped: string[] = []
  const store = new HarnessStore(':memory:')
  const host = new HarnessHost({
    store, projectRoot: () => cwd, can: () => true, enableWorkflowDsl: true, enableProjectBeeProfiles: true,
    onError: code => { skipped.push(code) },
    runtimes: [{
      id: 'fake', adapterId: 'scripted',
      create: () => createClient({
        identity: { adapterId: 'scripted', runtimeConfigId: 'fake' },
        adapter: createScriptedAdapter({
          async onOpen(params) {
            const main = params.mcpServers?.find(server => server.name === 'anureo-swarm')
            if (main?.type === 'http') { tools = main; mainInstructions = params.instructions ?? '' }
            else if (params.mcpServers?.some(server => server.name === 'anureo-swarm-member')) memberInstructions.push(params.instructions ?? '')
            else ordinarySessionTools = params.mcpServers ?? []
          },
          async execute(requestMessage, sink) {
            if (requestMessage.method !== 'input/submit') return
            const turnId = randomUUID()
            await sink.emit({ type: 'turn/started', payload: { turnId } })
            const prompt = requestMessage.params.input.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
            let text: string
            if (prompt === request) {
              const root = await call('bee_catalog', { categoryPath: [] })
              expect(root).toMatchObject({ categories: ['研发'], profiles: [{ id: 'general' }] })
              expect(await call('bee_catalog', { categoryPath: ['研发'] })).toEqual({ categoryPath: ['研发'], categories: ['Compose'], profiles: [] })
              const leaf = await call('bee_catalog', { categoryPath: ['研发', 'Compose'] })
              expect(leaf).toMatchObject({ categories: [], profiles: [{ id: 'tester', profileScope: 'project', default: true }] })
              expect(JSON.stringify(leaf)).not.toContain('Check boundary cases carefully.')
              const absent = await mcp(tools!, 'tools/call', { name: 'bee_catalog', arguments: { categoryPath: ['unknown'] } })
              expect(absent.isError).toBe(true)
              expect(absent.content?.[0]?.text).toContain('SWARM_BEE_CATEGORY_NOT_FOUND')
              expect((await call('bee_status')).bees).toEqual([])
              const bee = await call('bee_create', { profileId: leaf.profiles[0].id, profileScope: leaf.profiles[0].profileScope })
              expect(bee).toMatchObject({ profileId: 'tester', profileScope: 'project', sourceFile: '.anureo/bees/研发/Compose/tester.yaml' })
              const delegated = await call('bee_delegate', { beeId: bee.beeId, task: 'Check boundaries', context: 'Test workspace', constraints: 'Read only', expectedOutput: 'Findings' })
              expect(await call('bee_wait', { taskId: delegated.taskId })).toMatchObject({ state: 'completed' })
              await call('bee_close', { beeId: bee.beeId })
              const catalog = await call('compose_dsl_catalog')
              const run = async (profile: string, nonce: string) => {
                const started = await call('compose_dsl_run', { source: source(profile), args: {}, operationKey: `${catalog.operationScope}:${nonce}` })
                return call('compose_status', { runId: started.runId, timeoutMs: 5000 })
              }
              const good = await run(`${leaf.profiles[0].profileScope}/${leaf.profiles[0].id}`, 'good')
              const missing = await run('project/ghost', 'ghost')
              text = JSON.stringify({ good: good.status, goodResult: good.workflow?.result, missing: missing.status })
            } else text = JSON.stringify({ text: 'boundaries checked' })
            await sink.emit({ type: 'item/completed', payload: { item: { id: 'answer', type: 'agentMessage', phase: 'final', text } } }, { turnId })
            await sink.emit({ type: 'turn/completed', payload: { turnId, status: 'completed' } })
            return { submissionId: requestMessage.params.submissionId, accepted: true, disposition: 'started', turnId }
          },
        }),
      }),
    }],
  })
  const finished = Promise.withResolvers<void>()
  const connection: HostConnection = {
    id: 'profile-dsl', principal: () => ({ userId: 'editor', mode: 'on' }),
    send(message) { if (message.method === 'hx.event' && (message.params as HostEvent).event.type === 'turn/completed') finished.resolve() },
  }
  try {
    const beeRoot = path.join(cwd, '.anureo', 'bees')
    await mkdir(path.join(beeRoot, '研发', 'Compose'), { recursive: true })
    await writeFile(path.join(beeRoot, 'general.yaml'), JSON.stringify({ name: 'General', description: 'General work', instructions: 'Check general cases.' }))
    await writeFile(path.join(beeRoot, '研发', 'Compose', 'tester.yaml'), JSON.stringify({ name: 'Tester', description: 'Checks edge cases', instructions: 'Check boundary cases carefully.' }))
    await writeFile(path.join(beeRoot, 'broken.yaml'), '{ not yaml')
    await host.request(connection, 'hx.initialize', { protocolVersions: [1], clientInfo: { name: 'test', version: '1' } })
    await host.request(connection, 'hx.session.create', { projectId: 'project', runtimeConfigId: 'fake', idempotencyKey: 'ordinary' })
    expect(ordinarySessionTools).toEqual([])
    expect(skipped).toEqual([])
    const { sessionId } = await host.request(connection, 'hx.session.create', { projectId: 'project', runtimeConfigId: 'fake', executionMode: 'swarm', idempotencyKey: 'create' })
    expect(mainInstructions).toContain('"id":"general"')
    expect(mainInstructions).toContain('"categories":["研发"]')
    expect(mainInstructions).not.toContain('"id":"tester"')
    expect(mainInstructions).not.toContain('Checks edge cases')
    expect(mainInstructions).not.toContain('Check boundary cases carefully.')
    await rename(path.join(beeRoot, '研发'), path.join(beeRoot, 'Quality'))
    await host.request(connection, 'hx.events.subscribe', { sessionId: sessionId!, afterSeq: 0 })
    await host.request(connection, 'hx.turn.start', { sessionId: sessionId!, idempotencyKey: 'run', expectedRevision: store.session(sessionId!).revision, input: [{ type: 'text', text: request }] })
    await finished.promise
    const { events } = await host.request(connection, 'hx.events.read', { sessionId: sessionId!, afterSeq: 0 })
    const items = events.flatMap(({ event }) => event.type === 'item/completed' ? [event.payload.item] : [])
    const answer = items.find(item => item.type === 'agentMessage' && item.text?.includes('goodResult')) as { text: string } | undefined
    expect(JSON.parse(answer!.text)).toEqual({ good: 'completed', goodResult: 'boundaries checked', missing: 'failed' })
    expect(memberInstructions).toHaveLength(2)
    for (const instructions of memberInstructions) expect(instructions).toContain('Check boundary cases carefully.')
    const subagents = items.filter(item => item.type === 'subagent') as { extensions?: { swarm?: { kind?: string; profileId?: string; profileScope?: string; sourceFile?: string } } }[]
    expect(subagents.map(item => item.extensions?.swarm)).toContainEqual(expect.objectContaining({ kind: 'fixed', profileId: 'tester', profileScope: 'project', sourceFile: '.anureo/bees/研发/Compose/tester.yaml' }))
    // The malformed profile was skipped and reported without blocking the session.
    expect(skipped).toContain('SWARM_PROFILE_LOAD_FAILED')
    await host.request(connection, 'hx.session.create', { projectId: 'project', runtimeConfigId: 'fake', executionMode: 'swarm', idempotencyKey: 'new-snapshot' })
    expect(mainInstructions).toContain('"categories":["Quality"]')
  } finally {
    await host.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 15_000)
