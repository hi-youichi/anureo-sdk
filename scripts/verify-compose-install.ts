// Copy into a project that installed the release packages before running with Bun.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agent, runDurable } from '@anureo/compose'
import { agent as legacyAgent, workflow } from '@anureo/workflow'
import * as swarmCompose from '@anureo/adapter-swarm/compose'
import * as swarmWorkflow from '@anureo/adapter-swarm/workflow'
import { createScriptedAdapter } from '@anureo/conformance'
import { createClient } from '@anureo/sdk'

assert.equal(legacyAgent, agent)
assert.equal(workflow, runDurable)
assert.equal(swarmWorkflow, swarmCompose)

const directory = await mkdtemp(join(tmpdir(), 'anureo-compose-install-'))
const adapter = createScriptedAdapter()
const client = await createClient({ adapter, identity: { adapterId: 'scripted', runtimeConfigId: 'compose-install' } })
try {
  const options = { name: 'verify-compose-install', revision: '1', directory, input: null }
  const first = await runDurable(options, () => legacyAgent('shared journal', { client, cwd: directory }))
  const journal = JSON.parse(await readFile(join(directory, first.runId, 'journal.json'), 'utf8'))
  assert.deepEqual(journal.map((record: { type: string }) => record.type), ['started', 'result'])
  assert.equal(adapter.opened.length, 1)

  const replay = await workflow({ ...options, resumeFrom: first.runId }, () => agent('shared journal', { client, cwd: directory }))
  assert.equal(replay.status, 'completed')
  assert.equal(replay.result, 'shared journal')
  assert.equal(adapter.opened.length, 1)
} finally {
  await client.dispose()
  await rm(directory, { recursive: true, force: true })
}

// Keep the project under the installed packages so its registration resolves by name.
const project = await mkdtemp(join(process.cwd(), '.compose-install-'))
const cli = fileURLToPath(new URL('./node_modules/@anureo/cli/bin/anureo.ts', import.meta.url))
const backend = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url))
try {
  const registrations = join(project, '.anureo', 'workflows')
  await mkdir(registrations, { recursive: true })
  await writeFile(join(registrations, 'greet.mjs'), `
    import { beer } from '@anureo/adapter-swarm/compose'
    export default {
      id: 'greet', description: 'Greet through one bee', revision: '1',
      run: ({ name }, { client, cwd }) => beer('greet ' + name, { client, cwd }),
    }
  `)
  const first = await invokeCli('--compose', 'greet', '{"name":"Compose"}')
  assert.equal(first.steps.started, 1)
  const replay = await invokeCli('--resume-compose', 'greet', first.runId)
  assert.equal(replay.steps.started, 0)
  assert.deepEqual(replay.taskIds, [])
  assert.equal(replay.result, first.result)
} finally {
  await rm(project, { recursive: true, force: true })
}

async function invokeCli(...flags: string[]) {
  const child = Bun.spawn([process.execPath, cli, '--cd', project, '--harness', 'swarm:acp',
    '--command', 'node', '--args', JSON.stringify([backend]), '--output', 'result', ...flags],
  { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  assert.equal(code, 0, stderr || stdout)
  const result = JSON.parse(stdout)
  assert.equal(result.status, 'completed')
  return JSON.parse(result.text)
}
