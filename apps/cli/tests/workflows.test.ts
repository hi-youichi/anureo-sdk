import { expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runCli, type CliDependencies } from '../src/cli'
import { loadSwarmWorkflows } from '../src/workflows'

const fixture = fileURLToPath(new URL('../../../packages/adapter/swarm/tests/fake-acp.mjs', import.meta.url))
const beerEntry = pathToFileURL(fileURLToPath(new URL('../../../packages/adapter/swarm/src/compose/index.ts', import.meta.url))).href

async function invoke(args: string[], dependencies: Pick<CliDependencies, 'cwd' | 'homeDirectory'> = {}) {
  let stdout = ''
  let stderr = ''
  const code = await runCli(args, {
    ...dependencies,
    stdout: text => { stdout += text },
    stderr: text => { stderr += text },
  })
  return { code, stdout, stderr }
}

test('discovers project workflows over user workflows with the same id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anureo-workflows-'))
  try {
    const home = join(root, 'home')
    const project = join(root, 'project')
    const userWorkflows = join(home, '.anureo', 'workflows')
    const projectWorkflows = join(project, '.anureo', 'workflows')
    await Promise.all([mkdir(userWorkflows, { recursive: true }), mkdir(projectWorkflows, { recursive: true })])
    const registration = (id: string, marker: string) => `{ id: ${JSON.stringify(id)}, description: ${JSON.stringify(marker)}, revision: '1', run: async () => ${JSON.stringify(marker)} }`
    await Promise.all([
      writeFile(join(userWorkflows, 'dupe.ts'), `export default ${registration('dupe', 'user')}`),
      writeFile(join(projectWorkflows, 'dupe.ts'), `export const workflow = ${registration('dupe', 'project')}; export default ${registration('ignored', 'default')}`),
      writeFile(join(projectWorkflows, 'solo.ts'), `export default ${registration('solo', 'only')}`),
    ])
    const loaded = await loadSwarmWorkflows(project, home)
    expect(loaded.map(workflow => [workflow.id, workflow.scope, workflow.description])).toEqual([
      ['dupe', 'project', 'project'],
      ['solo', 'project', 'only'],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runs a legacy registration and resumes it through both flag names without dispatching a bee again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anureo-workflows-'))
  try {
    const project = join(root, 'project')
    const workflowsDirectory = join(project, '.anureo', 'workflows')
    await mkdir(workflowsDirectory, { recursive: true })
    await writeFile(join(workflowsDirectory, 'greet.ts'), [
      `import { beer } from ${JSON.stringify(beerEntry)}`,
      `import type { Client } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../../../packages/sdk/src/index.ts', import.meta.url))).href)}`,
      "export const workflow = {",
      "  id: 'greet', description: 'Greet through one bee step', revision: '1',",
      "  run: async (args: { name: string }, ctx: { client: Client; cwd: string; runId: string; signal: AbortSignal }) =>",
      "    ({ text: await beer(`greet ${args.name}`, { client: ctx.client, cwd: ctx.cwd }) }),",
      "}",
      '',
    ].join('\n'))
    const args = ['--harness', 'swarm:acp', '--command', 'node', '--args', JSON.stringify([fixture]), '--output', 'result']
    const dependencies = { cwd: project, homeDirectory: root }
    const { code, stdout, stderr } = await invoke([...args, '--workflow', 'greet', '{"name":"CLI"}'], dependencies)
    expect(stderr).toBe('')
    expect(code).toBe(0)
    const result = JSON.parse(stdout)
    expect(result.status).toBe('completed')
    expect(result.items.filter((item: { type: string }) => item.type === 'subagent')).toHaveLength(1)
    expect(JSON.parse(result.text).status).toBe('completed')
    expect(JSON.parse(JSON.parse(result.text).result).text).toContain('Hello')
    // The journal directory is created under the project .anureo tree.
    const runsDirectory = join(project, '.anureo', 'workflow-runs')
    const runId = JSON.parse(result.text).runId as string
    expect(await readdir(join(runsDirectory, runId))).toContain('journal.json')
    for (const flags of [
      ['--resume-compose', 'greet', runId],
      ['--resume-workflow', 'greet', runId],
      [runId, '--resume-workflow=greet'],
      ['--resume-workflow', 'greet', '--', runId],
      ['--workflow', `greet --resume=${runId}`, '{}'],
    ]) {
      const resumed = await invoke([...args, ...flags], dependencies)
      expect(resumed).toMatchObject({ code: 0, stderr: '' })
      const payload = JSON.parse(JSON.parse(resumed.stdout).text)
      expect(payload).toMatchObject({ status: 'completed', runId, steps: { started: 0 }, taskIds: [], result: JSON.parse(result.text).result })
      expect(payload.journalRunId).not.toBe(runId)
    }
    const compose = await invoke([...args, '--compose', 'greet', '{"name":"CLI   with spaces"}'], dependencies)
    expect(compose).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(JSON.parse(compose.stdout).text).result).toContain('CLI   with spaces')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

test('rejects --workflow without a swarm harness and validates args as JSON objects', async () => {
  expect(await invoke(['--harness', 'claude', '--workflow', 'greet', '{}'])).toMatchObject({
    code: 2, stderr: expect.stringContaining('--workflow requires a swarm harness'),
  })
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'anureo-workflows-'))
  try {
    const result = await invoke([
      '--harness', 'swarm:acp', '--command', 'node', '--args', JSON.stringify([fixture]),
      '--workflow', 'greet', 'not-json',
    ], { cwd: fixtureRoot })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('must be a JSON args object')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('resumes journals written by the published 0.3.16 workflow package', async () => {
  const project = await mkdtemp(join(tmpdir(), 'anureo-compose-legacy-'))
  try {
    const registrations = join(project, '.anureo', 'workflows')
    await mkdir(registrations, { recursive: true })
    const entry = new URL('../../../packages/compose/src/index.ts', import.meta.url).href
    await writeFile(join(registrations, 'legacy.mjs'), `
      import { journaledCall } from ${JSON.stringify(entry)}
      export default {
        id: 'legacy', description: 'Read a result from a legacy checkpoint', revision: '1',
        run: input => journaledCall({ prompt: 'lookup', canonical: { value: input.value } }, async () => {
          throw new Error('Replay must not dispatch the step')
        }),
      }
    `)
    const journals = fileURLToPath(new URL('./fixtures/legacy-0.3.16/', import.meta.url))
    const directory = join(project, '.anureo', 'workflow-runs')
    for (const runId of ['completed', 'unknown']) {
      await cp(join(journals, runId), join(directory, runId), { recursive: true })
    }
    const args = ['--harness', 'swarm:acp', '--command', 'node', '--args', JSON.stringify([fixture]), '--output', 'result', '--resume-compose', 'legacy']
    const dependencies = { cwd: project, homeDirectory: project }
    const completed = await invoke([...args, 'completed'], dependencies)
    expect(completed).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(JSON.parse(completed.stdout).text)).toMatchObject({
      status: 'completed', steps: { started: 0 }, result: JSON.stringify('from release'),
    })
    const unknown = await invoke([...args, 'unknown'], dependencies)
    expect(unknown.code).toBe(2)
    expect(JSON.parse(JSON.parse(unknown.stdout).text)).toMatchObject({
      status: 'failed', steps: { started: 0 }, error: { code: 'WORKFLOW_RECONCILIATION_REQUIRED' },
    })
  } finally {
    await rm(project, { recursive: true, force: true })
  }
}, 30_000)

test('requires a registration ID and a run ID when resuming with --resume-compose', async () => {
  for (const flags of [
    ['--resume-compose', 'legacy'],
    ['--resume-compose', 'legacy', 'one two'],
  ]) {
    expect(await invoke(['--harness', 'swarm', ...flags])).toMatchObject({
      code: 2, stderr: expect.stringContaining('--resume-compose requires <id> <runId>'),
    })
  }
  expect(await invoke(['--harness', 'swarm', '--compose', 'legacy', '--resume-workflow', 'legacy', 'run'])).toMatchObject({
    code: 2, stderr: expect.stringContaining('use a single Compose run or resume flag'),
  })
})

test('reserved Compose directives never become prompts in projects without registrations', async () => {
  const project = await mkdtemp(join(tmpdir(), 'anureo-compose-empty-'))
  try {
    const args = ['--harness', 'swarm:acp', '--command', 'node', '--args', JSON.stringify([fixture]), '--output', 'result']
    const dependencies = { cwd: project, homeDirectory: project }
    const listing = await invoke([...args, '/compose list'], dependencies)
    expect(listing.code).toBe(0)
    expect(JSON.parse(JSON.parse(listing.stdout).text)).toEqual({ composes: [] })
    const missing = await invoke([...args, '--compose', 'missing', '{"test":true}'], dependencies)
    expect(missing.code).toBe(2)
    expect(JSON.parse(missing.stdout)).toMatchObject({ status: 'failed', error: { code: 'SWARM_UNKNOWN_WORKFLOW' } })
  } finally {
    await rm(project, { recursive: true, force: true })
  }
}, 30_000)
