import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createScriptedAdapter } from '@anureo/conformance'
import { validateJsonSchema } from '@anureo/protocol'
import { createClient } from '@anureo/sdk'
import { HarnessHost, type HostConnection } from '../src/host'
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
