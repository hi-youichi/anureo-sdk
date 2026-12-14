// Durable-run recovery tests that launch a real child process and kill it at a journal boundary.
// Kept apart from workflow.test.ts so the default suite does not spawn processes.
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient, type Client } from '@anureo/sdk'
import { createScriptedAdapter, type FakeAdapterOptions } from '@anureo/conformance'
import { runDurable, agent } from './index'
import { digest } from './persistence/json'
import type { JournalEvent } from './persistence/records'
import { failingExecute } from './test-helpers'

const clients: Client[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.dispose()))
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
/** Create isolated run storage; afterEach removes it after disposing the test's clients. */
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'anureo-workflow-'))
  roots.push(directory)
  return { directory, name: 'test', revision: '1', input: {} }
}

test('a failed journal replacement preserves exact-key uncertainty in the manifest', async () => {
  const options = { ...await setup(), name: 'crash-test' }
  await runCrashFixture(options.directory, 'unpublished-unknown', 0)
  const source = join(options.directory, 'crashed')
  const journal = JSON.parse(await readFile(join(source, 'journal.json'), 'utf8')) as JournalEvent[]
  expect(journal.map(event => event.type)).toEqual(['started'])
  const manifest = JSON.parse(await readFile(join(source, 'run.json'), 'utf8'))
  expect(manifest).toMatchObject({ status: 'failed', journalDigest: digest(journal), failure: {
    outcomeUnknown: true,
    unpublishedUnknownFailures: [{
      ...journal[0], type: 'failed', code: 'NATIVE_FAILED', outcomeUnknown: true,
    }],
  } })

  const { client, adapter } = await crashClient()
  const resumed = { ...options, resumeFrom: 'crashed' }
  await expect(runDurable({ ...resumed, runId: 'blocked' }, () => agent('work', { client, cwd: options.directory })))
    .rejects.toMatchObject({ code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
  await expect(runDurable({ ...resumed, resumeFrom: 'blocked' }, () => agent('work', { client, cwd: options.directory })))
    .rejects.toMatchObject({ code: 'WORKFLOW_RECONCILIATION_REQUIRED' })
  expect(adapter.opened).toHaveLength(0)
  const other = await runDurable(resumed, () => agent('other', { client, cwd: options.directory }))
  expect(other.result).toBe('other')
  await writeFile(join(source, 'journal.json'), '[]')
  await expect(runDurable(resumed, () => agent('work', { client, cwd: options.directory })))
    .rejects.toMatchObject({ code: 'WORKFLOW_CHECKPOINT_INVALID' })
  expect(adapter.opened).toHaveLength(1)
})

// Windows terminates the fixture with status 1. Unix shells report 128 + SIGKILL.
const crashExitCode = process.platform === 'win32' ? 1 : 137

test('real process death at durable boundaries replays committed agent work only', async () => {
  for (const phase of ['before-started', 'after-execute', 'before-final', 'after-later-result']) {
    const options = await setup()
    await runCrashFixture(options.directory, phase, crashExitCode)
    if (phase === 'before-started' || phase === 'after-execute') {
      const journal = JSON.parse(await readFile(join(options.directory, 'crashed', 'journal.json'), 'utf8')) as JournalEvent[]
      expect(journal.map(event => event.type)).toEqual(phase === 'before-started' ? [] : ['started'])
    }
    const { client, adapter } = await crashClient()
    const result = await runDurable({ ...options, name: 'crash-test', resumeFrom: 'crashed' }, async () => {
      const first = agent('work', { client, cwd: options.directory })
      // An unfinished first key permits a rerun without invalidating the second key's saved result.
      return phase === 'after-later-result'
        ? Promise.all([first, agent('later', { client, cwd: options.directory })])
        : first
    })
    expect(result.result).toEqual(phase === 'after-later-result' ? ['work', 'later'] : 'work')
    expect(adapter.opened).toHaveLength(phase === 'before-final' ? 0 : 1)
    if (phase === 'after-later-result') {
      const submissions = adapter.calls.filter(call => call.method === 'input/submit')
      expect(submissions).toHaveLength(1)
      expect(submissions[0]?.params).toMatchObject({ input: [{ type: 'text', text: 'work' }] })
    }
    await client.dispose()
  }
}, 15000)

test('a retry invalidates inherited suffix results even when the process dies before the next call', async () => {
  const options = { ...await setup(), name: 'crash-test' }
  const fail = failingExecute({ code: 'NATIVE_FAILED', message: 'failed', retryable: false, outcomeUnknown: false })
  const { client: sourceClient } = await crashClient({
    async execute(call, sink) {
      if (call.method === 'input/submit' && 'input' in call.params
        && call.params.input.some(part => part.type === 'text' && part.text === 'work')) return fail(call, sink)
      return undefined
    },
  })
  const cwd = options.directory
  const source = await runDurable({ ...options, runId: 'source' }, async () => {
    await agent('prefix', { client: sourceClient, cwd })
    await expect(agent('work', { client: sourceClient, cwd })).rejects.toMatchObject({ code: 'NATIVE_FAILED' })
    return agent('later', { client: sourceClient, cwd })
  })
  expect(source.status).toBe('incomplete')
  expect(source.result).toBe('later')
  await runCrashFixture(cwd, 'after-retry', crashExitCode)
  const journal = JSON.parse(await readFile(join(cwd, 'crashed', 'journal.json'), 'utf8')) as JournalEvent[]
  expect(journal.slice(-2)).toMatchObject([{ type: 'started' }, { type: 'result', result: 'work' }])

  const { client, adapter } = await crashClient()
  const result = await runDurable({ ...options, resumeFrom: 'crashed' }, async () => {
    const prefix = await agent('prefix', { client, cwd })
    const work = await agent('work', { client, cwd })
    const later = await agent('later', { client, cwd })
    return [prefix, work, later]
  })
  expect(result.result).toEqual(['prefix', 'work', 'later'])
  const submissions = adapter.calls.filter(call => call.method === 'input/submit')
  expect(submissions).toHaveLength(1)
  expect(submissions[0]?.params).toMatchObject({ input: [{ type: 'text', text: 'later' }] })
})

async function runCrashFixture(directory: string, phase: string, exitCode: number): Promise<void> {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/workflow-crash.ts', import.meta.url)),
    directory, phase], { stdout: 'ignore', stderr: 'pipe' })
  const error = await new Response(child.stderr).text()
  expect(error).toBe('')
  expect(await child.exited).toBe(exitCode)
}

async function crashClient(options?: FakeAdapterOptions) {
  const adapter = createScriptedAdapter(options)
  const client = await createClient({ adapter, identity: { adapterId: 'scripted', runtimeConfigId: 'crash-fixture' } })
  clients.push(client)
  return { client, adapter }
}
